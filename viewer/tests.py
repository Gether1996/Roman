import json
import shutil
import tempfile
from datetime import datetime, time, timedelta
from pathlib import Path
from unittest.mock import patch

from django.conf import settings
from django.test import TestCase, override_settings

from accounts.models import CustomUser
from Roman.backend_funcs import content as content_store
from Roman.backend_funcs.reservation import approve_token
from viewer.models import AlreadyMadeReservation, GalleryPhoto, Reservation, SiteContentRevision, TurnedOffDay, VoucherPhoto


def _config_copy():
    tmp = Path(tempfile.mkdtemp()) / 'config.ini'
    shutil.copy(settings.BASE_DIR / 'config.ini', tmp)
    return tmp


CONFIG = _config_copy()


def next_weekday(weekday_name, min_days=3):
    day = datetime.now().date() + timedelta(days=min_days)
    while day.strftime('%A') != weekday_name:
        day += timedelta(days=1)
    return day


@override_settings(CONFIG_INI_PATH=CONFIG, ALLOWED_HOSTS=['testserver'],
                   EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
class BaseTest(TestCase):
    def setUp(self):
        self.admin = CustomUser.objects.create(email='admin@test.sk', username='admin@test.sk', is_superuser=True, is_staff=True)
        self.admin.set_password('x-strong-pass-1')
        self.admin.save()

    def post(self, url, data, client=None):
        return (client or self.client).post(url, json.dumps(data), content_type='application/json')

    def booking(self, **overrides):
        day = next_weekday('Monday')
        data = {
            'selectedDate': day.strftime('%Y-%m-%d'), 'timeSlot': '10:00', 'duration': 60,
            'massageName': '60 min masáž', 'nameSurname': 'Ján Test', 'email': 'jan@test.sk',
            'phone': '0900123456', 'worker': 'Roman', 'note': '', 'consent': True,
        }
        data.update(overrides)
        return data


class ContentTests(BaseTest):
    def test_defaults_match_previous_site(self):
        content = content_store.get_content()
        services = {s['backend_name']: s for s in content['services']}
        self.assertEqual(services['60 min masáž']['price'], '35 €')
        self.assertEqual(services['45 min SM systém']['workers'], ['Roman'])
        self.assertEqual([t['key'] for t in content['therapists']], ['Roman', 'Evka'])
        self.assertEqual(content['contact']['email'], 'salonaminask@gmail.com')

    def test_public_bootstrap_hides_private_data(self):
        AlreadyMadeReservation.objects.create(name_surname='Tajný klient', email='x@y.sk')
        data = self.client.get('/api/bootstrap/').json()
        self.assertNotIn('notification_email', data['content']['general'])
        options = self.client.get('/api/reservation-bootstrap/').json()['user_options']
        self.assertEqual(options, [])

    def test_bootstrap_tells_which_photo_sections_exist(self):
        self.assertEqual(self.client.get('/api/bootstrap/').json()['home_media'], {'gallery': False, 'vouchers': False})
        GalleryPhoto.objects.create(photo='static/images/a.jpg')
        VoucherPhoto.objects.create(photo='static/images/b.jpg', is_visible=False)
        self.assertEqual(self.client.get('/api/bootstrap/').json()['home_media'], {'gallery': True, 'vouchers': False})

    def test_admin_can_save_and_restore_section(self):
        self.client.force_login(self.admin)
        response = self.post('/api/admin/content/hero/', {'data': {'subtitle': {'sk': 'Nový text', 'en': ''}}})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(content_store.get_section('hero')['subtitle']['sk'], 'Nový text')
        self.post('/api/admin/content/hero/', {'data': {'subtitle': {'sk': 'Druhý text', 'en': ''}}})
        revision = SiteContentRevision.objects.filter(section='hero').first()
        self.post(f'/api/admin/revisions/{revision.id}/restore/', {})
        self.assertEqual(content_store.get_section('hero')['subtitle']['sk'], 'Nový text')

    def test_invalid_content_is_rejected(self):
        self.client.force_login(self.admin)
        bad_duration = self.post('/api/admin/content/services/', {'data': [{'name': {'sk': 'X'}, 'duration': 33, 'workers': ['Roman']}]})
        self.assertEqual(bad_duration.status_code, 400)
        bad_link = self.post('/api/admin/content/contact/', {'data': {'instagram': 'javascript:alert(1)'}})
        self.assertEqual(bad_link.status_code, 400)
        remove_worker = self.post('/api/admin/content/therapists/', {'data': [{'key': 'Roman', 'name': 'Roman'}]})
        self.assertEqual(remove_worker.status_code, 400)

    def test_admin_api_requires_superuser(self):
        for url in ('/api/admin/dashboard/', '/api/admin/reservations/', '/api/admin/content/', '/api/admin/clients/'):
            self.assertEqual(self.client.get(url).status_code, 403, url)


class BookingTests(BaseTest):
    def test_public_booking_requires_consent(self):
        response = self.post('/create_reservation/', self.booking(consent=False))
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error_code'], 'CONSENT_REQUIRED')
        ok = self.post('/create_reservation/', self.booking())
        self.assertEqual(ok.status_code, 200, ok.content)
        self.assertIsNotNone(Reservation.objects.get().consent_at)

    def test_public_booking_rejects_unknown_service_and_too_soon(self):
        self.assertEqual(self.post('/create_reservation/', self.booking(massageName='Zlatá masáž')).json()['error_code'], 'INVALID_SERVICE')
        tomorrow = (datetime.now().date() + timedelta(days=1)).strftime('%Y-%m-%d')
        self.assertEqual(self.post('/create_reservation/', self.booking(selectedDate=tomorrow)).json()['error_code'], 'TOO_SOON')

    def test_booking_disabled_for_therapist(self):
        therapists = content_store.get_section('therapists')
        therapists[0]['booking_enabled'] = False
        content_store.save_section('therapists', therapists)
        self.assertEqual(self.post('/create_reservation/', self.booking()).json()['error_code'], 'WORKER_UNAVAILABLE')

    def test_taken_time_asks_for_another_one(self):
        self.assertEqual(self.post('/create_reservation/', self.booking()).status_code, 200)
        response = self.post('/create_reservation/', self.booking(nameSurname='Eva Druhá', timeSlot='10:30', worker='Evka'))
        self.assertEqual(response.status_code, 409)
        data = response.json()
        self.assertEqual(data['error_code'], 'TIME_SLOT_TAKEN')
        self.assertEqual(data['message_sk'], 'Tento čas je už obsadený. Vyberte si prosím iný.')
        self.assertEqual(data['message_en'], 'This time has already been taken. Please choose another one.')
        self.assertEqual(Reservation.objects.count(), 1)

    def test_free_starts_are_enough_to_tell_which_durations_fit(self):
        # The booking page (static/vue/utils/booking.js, startsFor) offers a start T only when T, T+15 ... T+(D-30)
        # are all in available_slots. It must agree with /check_available_durations/.
        day = next_weekday('Monday')
        Reservation.objects.create(name_surname='A', worker='Evka', status='Schválená', active=True,
                                   datetime_from=datetime.combine(day, time(11)), datetime_to=datetime.combine(day, time(11, 45)))
        TurnedOffDay.objects.create(worker='Roman', date=day, whole_day=False, time_from=time(14), time_to=time(15, 30))
        iso = day.strftime('%Y-%m-%d')
        slots = self.post('/check_available_slots/', {'worker': 'Roman', 'selectedDate': iso}).json()['available_slots']
        self.assertTrue(slots)
        for slot in slots:
            start = datetime.strptime(slot, '%H:%M')
            fits = [d for d in (30, 45, 60, 90, 120)
                    if all((start + timedelta(minutes=shift)).strftime('%H:%M') in slots for shift in range(0, d - 29, 15))]
            durations = self.post('/check_available_durations/Roman/', {'pickedDateGeneralData': iso, 'timeSlot': slot}).json()
            self.assertEqual(fits, durations['available_durations'], slot)

    def test_parallel_requests_do_not_share_the_loaded_settings(self):
        # Another request that is just reloading the settings must not empty them under this one.
        def other_request_is_halfway():
            with patch('Roman.backend_funcs.system_config.config_dict', side_effect=RuntimeError):
                with self.assertRaises(RuntimeError):
                    self.client.get('/check_available_slots_ahead/Evka/')
            return 2

        with patch('Roman.backend_funcs.reservation.public_lead_days', side_effect=other_request_is_halfway):
            response = self.client.get('/check_available_slots_ahead/Roman/')
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['events'])

    def test_admin_booking_unchanged(self):
        self.client.force_login(self.admin)
        response = self.post('/create_reservation/', self.booking(consent=None, email='', phone='', massageName='Vlastná služba'))
        self.assertEqual(response.status_code, 200, response.content)
        self.assertTrue(Reservation.objects.get().active)


class ApproveLinkTests(BaseTest):
    def make(self, **kwargs):
        start = datetime.combine(next_weekday('Monday'), time(10, 0))
        return Reservation.objects.create(name_surname='A', worker='Roman', status='Čaká sa schválenie', active=False,
                                          datetime_from=start, datetime_to=start + timedelta(hours=1), **kwargs)

    def test_signed_link_approves_with_one_click(self):
        r = self.make(consent_at=datetime.now())
        response = self.client.get(f'/approve_reservation_mail/{r.id}/?t={approve_token(r.id)}')
        self.assertEqual(response.status_code, 200)
        r.refresh_from_db()
        self.assertTrue(r.active)

    def test_guessed_link_is_refused_for_new_reservations(self):
        r = self.make(consent_at=datetime.now())
        self.assertEqual(self.client.get(f'/approve_reservation_mail/{r.id}/').status_code, 403)
        self.assertEqual(self.client.get(f'/approve_reservation_mail/{r.id}/?t=wrong').status_code, 403)
        r.refresh_from_db()
        self.assertFalse(r.active)

    def test_legacy_link_from_old_email_still_works(self):
        r = self.make()
        self.client.get(f'/approve_reservation_mail/{r.id}/')
        r.refresh_from_db()
        self.assertTrue(r.active)


class AdminReservationTests(BaseTest):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        day = next_weekday('Monday')
        self.a = Reservation.objects.create(name_surname='A', worker='Roman', status='Schválená', active=True,
                                            datetime_from=datetime.combine(day, time(10)), datetime_to=datetime.combine(day, time(11)))
        self.b = Reservation.objects.create(name_surname='B', worker='Evka', status='Schválená', active=True,
                                            datetime_from=datetime.combine(day, time(13)), datetime_to=datetime.combine(day, time(14)))

    def test_move_conflict_respects_shared_room_and_break(self):
        # 11:00 start is inside the 15-min break after A (A ends 11:00) -> conflict
        response = self.post(f'/api/admin/reservations/{self.b.id}/update/', {'time_from': '11:00', 'duration': 60})
        self.assertEqual(response.status_code, 409)
        ok = self.post(f'/api/admin/reservations/{self.b.id}/update/', {'time_from': '11:15', 'duration': 60})
        self.assertEqual(ok.status_code, 200)
        forced = self.post(f'/api/admin/reservations/{self.b.id}/update/', {'time_from': '10:30', 'duration': 60, 'force': True})
        self.assertEqual(forced.status_code, 200)

    def test_list_and_dashboard_have_no_earnings(self):
        data = self.client.get('/api/admin/reservations/?when=all').json()
        self.assertEqual(data['total'], 2)
        self.assertNotIn('price', data['reservations'][0])
        dash = self.client.get('/api/admin/dashboard/').json()
        self.assertNotIn('month_revenue', dash['stats'])

    def test_deleting_user_keeps_reservations(self):
        user = CustomUser.objects.create(email='u@test.sk', username='u@test.sk')
        self.a.user = user
        self.a.save()
        self.assertEqual(self.client.delete(f'/api/admin/users/{user.id}/').status_code, 200)
        self.assertTrue(Reservation.objects.filter(id=self.a.id).exists())


class SystemConfigTests(BaseTest):
    def test_import_is_one_time_and_force_overwrites(self):
        from io import StringIO
        from django.core.management import call_command
        from Roman.backend_funcs.system_config import load_config
        from viewer.models import ConfigEntry

        ini = Path(tempfile.mkdtemp()) / 'config.ini'
        ini.write_text('[settings-roman]\ndays_ahead = 12\nworking_days = [\'Monday\']\n'
                       '[settings]\nreservations_per_page = 7\nbreak_minutes = 20\n', encoding='utf-8')
        call_command('import_config_ini', path=str(ini), stdout=StringIO())
        config = load_config()
        self.assertEqual(config['settings-roman']['days_ahead'], '12')
        self.assertEqual(config['settings']['break_minutes'], '20')
        # missing values are completed from the defaults (= original config.ini)
        self.assertEqual(config['settings-evka']['days_ahead'], '45')

        # a second deploy must not overwrite what the admin changed in the panel
        ConfigEntry.objects.filter(section='settings-roman', key='days_ahead').update(value='99')
        call_command('import_config_ini', path=str(ini), stdout=StringIO())
        self.assertEqual(load_config()['settings-roman']['days_ahead'], '99')

        call_command('import_config_ini', path=str(ini), force=True, stdout=StringIO())
        self.assertEqual(load_config()['settings-roman']['days_ahead'], '12')

    def test_admin_settings_are_saved_in_db_not_file(self):
        from viewer.models import ConfigEntry
        before = CONFIG.read_text(encoding='utf-8')
        self.client.force_login(self.admin)
        response = self.post('/save_settings/', {'days_ahead_evka': 21, 'break_minutes': 10})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(ConfigEntry.objects.get(section='settings-evka', key='days_ahead').value, '21')
        self.assertEqual(self.client.get('/api/settings-bootstrap/').json()['rules']['break_minutes'], 10)
        self.assertEqual(CONFIG.read_text(encoding='utf-8'), before)  # config.ini untouched


class AuditLogTests(BaseTest):
    def test_changes_are_logged_with_diffs(self):
        from viewer.models import AuditLog
        # public booking -> logged as visitor
        self.post('/create_reservation/', self.booking())
        entry = AuditLog.objects.get(area='reservation', action='create')
        self.assertEqual(entry.actor_type, 'visitor')
        self.assertIn('Ján Test', entry.summary)

        self.client.force_login(self.admin)
        reservation = Reservation.objects.get()
        self.post(f'/api/admin/reservations/{reservation.id}/update/', {'time_from': '11:00', 'personal_note': 'VIP'})
        update = AuditLog.objects.filter(action='update', area='reservation').first()
        fields = {c['field'] for c in json.loads(update.changes)}
        self.assertEqual(fields, {'time', 'personal_note'})
        self.assertEqual(update.actor_type, 'admin')

        self.post('/api/admin/content/hero/', {'data': {'subtitle': {'sk': 'Iný text', 'en': ''}}})
        content = AuditLog.objects.get(area='content')
        self.assertIn('Úvodná stránka', content.summary)
        self.assertTrue(any(c['field'] == 'subtitle.sk' and c['new'] == 'Iný text' for c in json.loads(content.changes)))

        self.post('/save_settings/', {'days_ahead_evka': 20})
        schedule = AuditLog.objects.get(area='schedule')
        self.assertIn('Evka', schedule.summary)

        self.client.delete('/delete_reservation/', json.dumps({'id': reservation.id}), content_type='application/json')
        self.assertTrue(AuditLog.objects.filter(action='delete', area='reservation').exists())

        data = self.client.get('/api/admin/history/?area=reservation').json()
        self.assertEqual(data['total'], 3)
        per_object = self.client.get(f'/api/admin/history/?object_type=Reservation&object_id={reservation.id}').json()
        self.assertEqual(per_object['total'], 3)

    def test_history_requires_superuser(self):
        self.assertEqual(self.client.get('/api/admin/history/').status_code, 403)

    def test_django_admin_changes_are_mirrored(self):
        from django.contrib.admin.models import CHANGE, LogEntry
        from django.contrib.contenttypes.models import ContentType
        from viewer.models import AuditLog, Review
        review = Review.objects.create(name_surname='X', worker='roman', message='m', stars=5)
        LogEntry.objects.log_action(self.admin.id, ContentType.objects.get_for_model(Review).id, review.id, str(review), CHANGE, 'Zmenené Hviezdičky')
        entry = AuditLog.objects.get(area='system')
        self.assertIn('Pokročilá správa dát', entry.summary)

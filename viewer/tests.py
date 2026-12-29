import ast
import json
import re
import shutil
import tempfile
from datetime import datetime, time, timedelta
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep
from types import SimpleNamespace
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth.tokens import PasswordResetTokenGenerator
from django.core import mail
from django.core.mail import EmailMultiAlternatives
from django.core.cache import cache
from django.db import IntegrityError, OperationalError, connection
from django.template.loader import render_to_string
from django.test import Client, RequestFactory, TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.utils.http import urlsafe_base64_encode

from accounts.models import CustomUser
from Roman.backend_funcs import content as content_store
from Roman.backend_funcs import emails
from Roman.backend_funcs.reservation import CANCELLED_STATUSES, approve_token, approve_waiting
from viewer.models import AlreadyMadeReservation, AuditLog, GalleryPhoto, Reservation, SiteContent, SiteContentRevision, TurnedOffDay, VoucherPhoto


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


class PageAssetsTests(BaseTest):
    """collectstatic checks only files named in CSS and templates, not those in the Vue modules and default content."""

    def test_static_files_named_in_code_exist(self):
        root = Path(settings.BASE_DIR)
        sources = [*(root / 'static/vue').rglob('*.js'), root / 'static/css/vue-app.css', root / 'Roman/backend_funcs/content_defaults.py']
        used = {name for source in sources for name in re.findall(r'/static/([\w./@-]+\.\w+)', source.read_text(encoding='utf-8'))}
        self.assertIn('images/mandala-logo.webp', used)
        self.assertEqual([name for name in sorted(used) if not (root / 'static' / name).is_file()], [])

    def test_page_loads_no_foreign_files_and_no_calendar(self):
        html = self.client.get('/').content.decode()
        files = re.findall(r'<(?:script|link rel="(?:stylesheet|preload|icon)")[^>]*?(?:src|href)="([^"]+)"', html)
        self.assertTrue(files)
        self.assertEqual([url for url in files if not url.startswith('/static/')], ['/api/bootstrap/'])  # only our data, asked for ahead
        self.assertNotIn('fullcalendar', html)

    def test_every_window_is_our_own(self):
        """Questions and results go through ask() / ConfirmDialog.js: no foreign library, no window of the browser, no text put in as HTML."""
        root = Path(settings.BASE_DIR)
        for source in [*(root / 'static/vue').rglob('*.js'), *(root / 'viewer/templates').glob('*.html')]:
            found = re.findall(r'(?i)swal|sweetalert|jquery|bootstrap\.bundle|v-html=|(?<![\w.$])(?:window\.)?(?:alert|confirm|prompt)\(["\'`]', source.read_text(encoding='utf-8'))
            self.assertEqual(found, [], source.name)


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


class SavedClientsTests(BaseTest):
    """Whom the admin can pick for a new reservation, and who may change the saved contacts."""

    def setUp(self):
        super().setUp()
        self.staff = Client()
        self.staff.force_login(self.admin)

    def visit(self, name, email, phone, days, **fields):
        start = datetime.combine(datetime.now().date() + timedelta(days=days), time(10))
        data = {'worker': 'Roman', 'status': 'Schválená', 'active': True, 'massage_name': '60 min masáž', **fields}
        return Reservation.objects.create(name_surname=name, email=email, phone_number=phone,
                                          datetime_from=start, datetime_to=start + timedelta(hours=1), **data)

    def options(self):
        return self.staff.get('/api/reservation-bootstrap/').json()['user_options']

    def test_only_the_superuser_gets_the_clients(self):
        AlreadyMadeReservation.objects.create(name_surname='Tajná Anna', email='tajna@test.sk', phone_number='0900111222')
        self.visit('Tajná Anna', 'ina@test.sk', '0911222333', -3)
        person = Client()
        person.force_login(CustomUser.objects.create(email='klient@test.sk', username='klient@test.sk', is_staff=True))
        for client in (Client(), person):
            response = client.get('/api/reservation-bootstrap/')
            self.assertEqual(response.json()['user_options'], [])
            for secret in ('Tajn', 'tajna@', 'ina@', '0900111222', '0911222333'):
                self.assertNotIn(secret, response.content.decode())
        self.assertEqual(len(self.options()), 2)

    def test_public_booking_does_not_change_a_saved_contact(self):
        AlreadyMadeReservation.objects.create(name_surname='Ján Test', email='pravy@test.sk', phone_number='0900000001')
        self.assertEqual(self.post('/create_reservation/', self.booking()).status_code, 200)
        saved = AlreadyMadeReservation.objects.get()
        self.assertEqual((saved.email, saved.phone_number), ('pravy@test.sk', '0900000001'))
        self.assertEqual({(o['name_surname'], o['email']) for o in self.options()}, {('Ján Test', 'pravy@test.sk'), ('Ján Test', 'jan@test.sk')})

    def test_public_booking_saves_a_new_client(self):
        self.post('/create_reservation/', self.booking())
        saved = AlreadyMadeReservation.objects.get()
        self.assertEqual((saved.name_surname, saved.email, saved.phone_number), ('Ján Test', 'jan@test.sk', '0900123456'))

    def test_admin_may_change_a_saved_contact(self):
        AlreadyMadeReservation.objects.create(name_surname='Ján Test', email='stary@test.sk', phone_number='0900 123 456')  # the same phone, a new e-mail
        self.assertEqual(self.post('/create_reservation/', self.booking(), client=self.staff).status_code, 200)
        self.assertEqual(AlreadyMadeReservation.objects.get().email, 'jan@test.sk')

    def saved(self, name='Anna Nová'):
        person = AlreadyMadeReservation.objects.get(name_surname=name)
        return person.email, person.phone_number

    def test_booking_by_the_admin_keeps_the_contact_of_somebody_else(self):
        AlreadyMadeReservation.objects.create(name_surname='Anna Nová', email='anna.a@test.sk', phone_number='0900 111 111')
        anna_b = self.booking(nameSurname='Anna Nová', email='anna.b@test.sk', phone='0900 222 222')
        self.assertEqual(self.post('/create_reservation/', anna_b, client=self.staff).status_code, 200)
        self.assertEqual(self.saved(), ('anna.a@test.sk', '0900 111 111'))
        self.assertEqual({(o['email'], o['phone']) for o in self.options()}, {('anna.a@test.sk', '0900 111 111'), ('anna.b@test.sk', '0900 222 222')})

    def test_new_client_written_by_the_admin_is_offered_next_time(self):
        self.assertEqual(self.options(), [])
        name_only = self.booking(nameSurname='Nový Klient', email='', phone='')
        self.assertEqual(self.post('/create_reservation/', name_only, client=self.staff).status_code, 200)
        self.post('/create_reservation/', self.booking(timeSlot='13:00', nameSurname='Druhá Nová', email='', phone='0900 555 555'), client=self.staff)
        self.assertEqual({(o['name_surname'], o['email'], o['phone']) for o in self.options()}, {('Nový Klient', '', ''), ('Druhá Nová', '', '0900 555 555')})
        self.assertTrue(all(o['next'] for o in self.options()))
        self.assertEqual(self.client.get('/api/reservation-bootstrap/').json()['user_options'], [])

    def test_booking_by_the_admin_never_erases_a_known_contact(self):
        AlreadyMadeReservation.objects.create(name_surname='Anna Nová', email='anna@test.sk', phone_number='0900 111 111')
        for hour, email, phone in ((9, '', ''), (11, '', '+421 900 111 111'), (13, 'ANNA@test.sk', ''), (15, '', '0900 999 999')):
            response = self.post('/create_reservation/', self.booking(timeSlot=f'{hour:02}:00', nameSurname='Anna Nová', email=email, phone=phone), client=self.staff)
            self.assertEqual(response.status_code, 200, response.content)
            saved = self.saved()
            self.assertEqual(saved[0].lower(), 'anna@test.sk')
            self.assertIn('111', saved[1] or '')

    def test_admin_completes_and_corrects_the_contact_of_the_same_person(self):
        AlreadyMadeReservation.objects.create(name_surname='Anna Nová')
        for hour, email, phone, expected in (
            (9, '', '0900 111 111', (None, '0900 111 111')),  # nothing was known
            (11, 'anna@test.sk', '0900111111', ('anna@test.sk', '0900111111')),
            (13, 'anna@test.sk', '0900 222 222', ('anna@test.sk', '0900 222 222')),  # only the phone was corrected
        ):
            self.post('/create_reservation/', self.booking(timeSlot=f'{hour:02}:00', nameSurname='Anna Nová', email=email, phone=phone), client=self.staff)
            self.assertEqual(self.saved(), expected)

    def test_editing_a_reservation_follows_the_same_rule(self):
        AlreadyMadeReservation.objects.create(name_surname='Anna Nová', email='anna@test.sk', phone_number='0900 111 111')
        mine = self.visit('Anna Nová', 'anna@test.sk', '0900 111 111', 5)
        other = self.visit('Anna Nová', 'ina@test.sk', '0900 333 333', 6)
        edit = lambda r, **data: self.assertEqual(self.post(f'/api/admin/reservations/{r.id}/update/', data, client=self.staff).status_code, 200)
        edit(mine, phone_number='0900 222 222')
        self.assertEqual(self.saved(), ('anna@test.sk', '0900 222 222'))
        edit(mine, email='', phone_number='')
        edit(other, phone_number='0900 444 444')
        self.assertEqual(self.saved(), ('anna@test.sk', '0900 222 222'))
        old = self.visit('Anna Nová', 'anna@test.sk', '0900 111 111', -30)
        edit(old, personal_note='Len poznámka')  # an old phone of an old reservation is not a correction
        self.assertEqual(self.saved(), ('anna@test.sk', '0900 222 222'))
        AlreadyMadeReservation.objects.all().delete()
        edit(mine, phone_number='0900 555 555')  # removed from the list on purpose
        self.assertFalse(AlreadyMadeReservation.objects.exists())
        edit(mine, name_surname='Anna Opravená')
        self.assertEqual(self.saved('Anna Opravená'), (None, '0900 555 555'))

    def test_people_with_the_same_name_are_offered_apart(self):
        AlreadyMadeReservation.objects.create(name_surname='Anna Nová', email='anna@test.sk', phone_number='0900 123 456')
        self.visit('Anna Nová', 'ANNA@test.sk', '+421 900 123 456', -10)  # the same contact, written differently
        self.visit('Anna Nová', '', '', -5)  # booked by the admin without a contact
        self.visit('Anna Nová', 'druha@test.sk', '0911 222 333', -2, worker='Evka', massage_name='45 min masáž')
        self.visit('Niekto Zmazaný', 'x@test.sk', '0911 000 000', -1)  # not a saved client any more
        options = self.options()
        self.assertEqual([(o['email'], o['phone'], o['last']['worker']) for o in options],
                         [('druha@test.sk', '0911 222 333', 'Evka'), ('anna@test.sk', '0900 123 456', 'Roman')])
        self.assertEqual(options[1]['last']['date'], (datetime.now().date() - timedelta(days=5)).isoformat())
        self.assertEqual(len({o['id'] for o in options}), 2)

    def test_last_and_next_visit(self):
        for name in ('Bez návštevy', 'Dávna', 'Zajtrajšia'):
            AlreadyMadeReservation.objects.create(name_surname=name)
        self.visit('Dávna', None, None, -40)
        self.visit('Dávna', None, None, -30, massage_name='90 min masáž')
        self.visit('Dávna', None, None, -1, status='Zrušená zákazníkom', active=False)
        self.visit('Zajtrajšia', None, None, 9)
        self.visit('Zajtrajšia', None, None, 1)
        options = self.options()
        self.assertEqual([o['name_surname'] for o in options], ['Zajtrajšia', 'Dávna', 'Bez návštevy'])
        day = lambda days: (datetime.now().date() + timedelta(days=days)).isoformat()
        self.assertEqual((options[0]['last'], options[0]['next']['date']), (None, day(1)))
        self.assertEqual(options[1]['last'], {'date': day(-30), 'time': '10:00', 'service': '90 min masáž', 'duration': 60, 'worker': 'Roman'})
        self.assertEqual((options[1]['next'], options[2]['last'], options[2]['next']), (None, None, None))

    def test_number_of_queries_does_not_grow_with_clients(self):
        def queries():
            with CaptureQueriesContext(connection) as context:
                self.options()
            return len(context)

        AlreadyMadeReservation.objects.create(name_surname='Klient 0')
        self.visit('Klient 0', None, None, -1)
        before = queries()
        for number in range(1, 30):
            AlreadyMadeReservation.objects.create(name_surname=f'Klient {number}')
            self.visit(f'Klient {number}', f'k{number}@test.sk', None, -number)
        self.assertEqual(queries(), before)


class ApproveLinkTests(BaseTest):
    def make(self, **kwargs):
        start = datetime.combine(next_weekday('Monday'), time(10, 0))
        return Reservation.objects.create(name_surname='A', worker='Roman', status='Čaká sa schválenie', active=False,
                                          datetime_from=start, datetime_to=start + timedelta(hours=1), **kwargs)

    def url(self, r, signed=True):
        return f'/approve_reservation_mail/{r.id}/' + (f'?t={approve_token(r.id)}' if signed else '')

    def assertWaiting(self, r):
        r.refresh_from_db()
        self.assertEqual((r.active, r.status, len(mail.outbox)), (False, 'Čaká sa schválenie', 0))

    def test_opening_the_link_changes_nothing(self):
        new, old = self.make(consent_at=datetime.now(), email='a@test.sk'), self.make(email='a@test.sk')
        for r, signed in ((new, True), (old, True), (old, False)):
            for method in (self.client.get, self.client.head):
                response = method(self.url(r, signed))
                self.assertEqual(response.status_code, 200)
                self.assertIn('no-store', response.headers['Cache-Control'])
                self.assertWaiting(r)
            html = self.client.get(self.url(r, signed)).content.decode()
            self.assertIn('Schváliť rezerváciu?', html)
            self.assertNotIn('<script', html)  # the form must never be sent by itself
        self.assertFalse(AuditLog.objects.filter(action='approve').exists())

    def test_button_approves_and_sends_once(self):
        r = self.make(consent_at=datetime.now(), email='a@test.sk', phone_number='0900 123 456')
        first, second = (self.client.post(self.url(r)) for _ in range(2))
        r.refresh_from_db()
        self.assertEqual((r.active, r.status), (True, 'Schválená'))
        self.assertEqual([m.to for m in mail.outbox], [['a@test.sk']])
        self.assertEqual(AuditLog.objects.filter(action='approve').count(), 1)
        self.assertContains(first, 'Klientovi sme poslali potvrdenie na a@test.sk.')
        self.assertContains(second, 'Rezervácia je už schválená')
        self.assertNotContains(second, 'sme poslali')
        self.assertContains(self.client.get(self.url(r)), 'Rezervácia je už schválená')
        for page in (first, second):
            self.assertNotContains(page, '<form')
            self.assertEqual(page.headers['Referrer-Policy'], 'no-referrer')

    def test_guessed_link_is_refused_for_new_reservations(self):
        r = self.make(consent_at=datetime.now(), phone_number='0900 123 456', email='a@test.sk')
        other = self.make()
        for url in (self.url(r, signed=False), self.url(r, signed=False) + '?t=wrong', self.url(r, signed=False) + f'?t={approve_token(other.id)}'):
            for method in (self.client.get, self.client.post):
                response = method(url)
                self.assertEqual((response.status_code, response.headers['Referrer-Policy']), (403, 'no-referrer'))
                self.assertContains(response, 'Prehľad rezervácií', status_code=403)
                self.assertNotRegex(response.content.decode(), r'0900|a@test|10:00|Roman|<form')
        self.assertWaiting(r)

    def test_legacy_link_from_old_email_still_works(self):
        r = self.make(phone_number='0900 123 456', email='a@test.sk', special_request='Bolí ma chrbát')
        Reservation.objects.filter(id=r.id).update(name_surname='Tajné Meno')
        private = r'0900|a@test|Tajné|Bolí'
        shown = self.client.get(self.url(r, signed=False)).content.decode()
        self.assertIn('10:00 – 11:00', shown)
        self.assertNotRegex(shown, private)
        done = self.client.post(self.url(r, signed=False)).content.decode()
        self.assertIn('Klientovi sme poslali potvrdenie.', done)
        self.assertNotRegex(done, private)
        r.refresh_from_db()
        self.assertEqual((r.active, len(mail.outbox)), (True, 1))
        self.client.force_login(self.admin)
        self.assertRegex(self.client.get(self.url(r, signed=False)).content.decode(), 'Tajné Meno')

    def test_page_shows_the_present_time_and_a_past_one(self):
        r = self.make(consent_at=datetime.now(), email='a@test.sk', phone_number='0900 123 456', special_request='<b>pozn</b>')
        link = self.url(r)
        Reservation.objects.filter(id=r.id).update(datetime_from=datetime(2099, 1, 15, 14, 30), datetime_to=datetime(2099, 1, 15, 15, 30), worker='Evka')
        page = self.client.get(link).content.decode()
        for text in ('štvrtok 15. 1. 2099', '14:30 – 15:30', 'Masáž · Evka', 'href="tel:0900123456"', '&lt;b&gt;pozn&lt;/b&gt;', 'href="/all_reservations/"'):
            self.assertIn(text, page)
        self.assertNotRegex(page, r'10:00 –|už prebehol')
        Reservation.objects.filter(id=r.id).update(datetime_from=datetime(2020, 1, 15, 10), datetime_to=datetime(2020, 1, 15, 11))
        self.assertContains(self.client.get(link), 'Tento termín už prebehol.')
        self.assertContains(self.client.post(link), 'Termín už prebehol, klientovi sme nič neposlali.')
        r.refresh_from_db()
        self.assertEqual((r.active, len(mail.outbox)), (True, 0))

    def test_cancelled_and_deleted_reservations(self):
        r = self.make(consent_at=datetime.now(), email='a@test.sk')
        link = self.url(r)
        for status, who in (('Zrušená zákazníkom', 'Zrušil ju klient.'), ('Zrušená Masérom', 'Zrušil ju salón.')):
            Reservation.objects.filter(id=r.id).update(status=status)
            for response in (self.client.get(link), self.client.post(link)):
                self.assertContains(response, who)
                self.assertNotContains(response, '<form')
            r.refresh_from_db()
            self.assertEqual((r.active, r.status), (False, status))
        r.delete()
        self.assertContains(self.client.post(link), 'Rezervácia sa nenašla', status_code=404)
        self.assertEqual(mail.outbox, [])

    def test_page_tells_the_truth_about_the_email(self):
        lost, silent = self.make(consent_at=datetime.now(), email='a@test.sk', phone_number='0900 123 456'), self.make(consent_at=datetime.now())
        with patch.object(EmailMultiAlternatives, 'send', side_effect=OSError('down')), self.assertLogs('Roman.backend_funcs.emails', 'ERROR'):
            page = self.client.post(self.url(lost)).content.decode()
        self.assertIn('nepodarilo odoslať', page)
        self.assertIn('tel:0900123456', page)
        self.assertNotIn('sme poslali', page)
        self.assertContains(self.client.get(self.url(silent)), 'Klient nemá e-mail')
        page = self.client.post(self.url(silent)).content.decode()
        self.assertIn('Klient nemá e-mail', page)
        self.assertNotIn('sme poslali', page)
        self.assertEqual(Reservation.objects.filter(active=True).count(), 2)

    def test_admin_api_tells_what_happened_to_the_email(self):
        self.client.force_login(self.admin)
        approve = lambda r: self.post('/approve_reservation/', {'id': r.id}).json()
        self.assertEqual(approve(self.make(email='a@test.sk')), {'status': 'success', 'client_email': 'sent'})
        self.assertEqual(approve(self.make())['client_email'], 'none')
        with patch.object(EmailMultiAlternatives, 'send', side_effect=OSError('down')), self.assertLogs('Roman.backend_funcs.emails', 'ERROR'):
            self.assertEqual(approve(self.make(email='a@test.sk')), {'status': 'success', 'client_email': 'failed'})

    def test_second_approval_sends_nothing(self):
        self.client.force_login(self.admin)
        approve = lambda: self.post('/approve_reservation/', {'id': r.id})
        for first in (lambda: self.client.post(self.url(r)), approve):  # by the link from the e-mail, by another open list
            r = self.make(email='a@test.sk', consent_at=datetime.now())
            mail.outbox.clear()
            first()
            again = approve()
            self.assertEqual((again.status_code, again.json()['error_code'], len(mail.outbox)), (409, 'ALREADY_APPROVED', 1))
            self.assertIn('už schválená', again.json()['message_sk'])
        self.assertEqual(AuditLog.objects.filter(action='approve').count(), 2)

    def test_cancellation_between_the_two_queries_wins(self):
        self.client.force_login(self.admin)
        r = self.make(email='a@test.sk')
        def cancelled_meanwhile(reservation):
            Reservation.objects.filter(id=reservation.id).update(status='Zrušená zákazníkom')
            return approve_waiting(reservation)
        with patch('Roman.backend_funcs.reservation.approve_waiting', cancelled_meanwhile):
            response = self.post('/approve_reservation/', {'id': r.id})
        r.refresh_from_db()
        self.assertEqual((response.json()['error_code'], r.active, len(mail.outbox)), ('ALREADY_CANCELLED', False, 0))

    def test_button_needs_the_csrf_token(self):
        r = self.make(consent_at=datetime.now(), email='a@test.sk')
        strict = Client(enforce_csrf_checks=True)
        refused = strict.post(self.url(r))
        self.assertContains(refused, 'Rezervácia ešte nie je schválená')
        self.assertWaiting(r)
        page = strict.get(self.url(r))
        self.assertEqual(page.headers['Referrer-Policy'], 'same-origin')
        token = re.search(r'name="csrfmiddlewaretoken" value="(\w+)"', page.content.decode()).group(1)
        for origin in ('null', 'https://zly.test'):
            strict.post(self.url(r), {'csrfmiddlewaretoken': token}, HTTP_ORIGIN=origin)
            self.assertWaiting(r)
        strict.post(self.url(r), {'csrfmiddlewaretoken': token}, HTTP_ORIGIN='http://testserver')
        r.refresh_from_db()
        self.assertEqual((r.active, len(mail.outbox)), (True, 1))

    def test_common_frame_needs_no_database(self):
        with self.assertNumQueries(0):  # the same frame is for 404 and 500
            page = render_to_string('error.html', {'message': 'Stránka sa nenašla', 'lang': 'en'})
        self.assertIn('<html lang="en">', page)


class ClientCancelTests(BaseTest):
    """What the profile offers: the client frees the time of an own reservation, also of a waiting one."""

    def setUp(self):
        super().setUp()
        self.owner = CustomUser.objects.create(email='jan@test.sk', username='jan@test.sk')
        self.stranger = CustomUser.objects.create(email='cudzi@test.sk', username='cudzi@test.sk')
        self.client.force_login(self.owner)
        self.assertEqual(self.post('/create_reservation/', self.booking()).status_code, 200)
        self.reservation = Reservation.objects.get()
        mail.outbox.clear()

    def cancel(self, client=None):
        return (client or self.client).delete('/deactivate_reservation/', json.dumps(
            {'reservation_id': self.reservation.id, 'reason': 'Ochorel som'}), content_type='application/json')

    def ten_is_free(self):
        data = {'worker': 'Roman', 'selectedDate': self.booking()['selectedDate']}
        return '10:00' in self.post('/check_available_slots/', data, client=Client()).json()['available_slots']

    def test_waiting_reservation_is_cancelled_and_the_time_is_free(self):
        self.assertEqual(self.reservation.status, 'Čaká sa schválenie')
        self.assertFalse(self.ten_is_free())
        self.assertEqual(self.cancel().json()['status'], 'success')
        self.reservation.refresh_from_db()
        self.assertEqual((self.reservation.active, self.reservation.status, self.reservation.cancellation_reason),
                         (False, 'Zrušená zákazníkom', 'Ochorel som'))
        self.assertTrue(self.ten_is_free())
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(self.post('/create_reservation/', self.booking(email='iny@test.sk'), client=Client()).status_code, 200)

    def test_foreign_reservation_is_refused(self):
        client = Client()
        self.assertEqual(self.cancel(client).status_code, 401)
        client.force_login(self.stranger)
        self.assertEqual(self.cancel(client).status_code, 403)
        self.reservation.refresh_from_db()
        self.assertEqual(self.reservation.status, 'Čaká sa schválenie')
        self.assertFalse(self.ten_is_free())
        self.assertEqual(mail.outbox, [])

    def test_past_and_cancelled_reservations_stay_as_they_are(self):
        start = datetime.now() - timedelta(hours=3)
        for changes, code, error in (
            ({'datetime_from': start, 'datetime_to': start + timedelta(hours=1)}, 400, 'RESERVATION_PAST'),
            ({'status': 'Zrušená Masérom'}, 409, 'ALREADY_CANCELLED'),
            ({'status': 'Zrušená zákazníkom'}, 409, 'ALREADY_CANCELLED'),
        ):
            Reservation.objects.update(**changes)
            before = Reservation.objects.values().get()
            response = self.cancel()
            self.assertEqual((response.status_code, response.json()['error_code']), (code, error))
            self.assertEqual(Reservation.objects.values().get(), before)
        self.assertEqual(mail.outbox, [])

    def test_reservation_cancelled_meanwhile_is_not_approved(self):
        self.cancel()
        mail.outbox.clear()
        admin = Client()
        admin.force_login(self.admin)
        response = self.post('/approve_reservation/', {'id': self.reservation.id}, client=admin)
        self.assertEqual((response.status_code, response.json()['error_code']), (409, 'ALREADY_CANCELLED'))
        self.reservation.refresh_from_db()
        self.assertEqual((self.reservation.active, self.reservation.status), (False, 'Zrušená zákazníkom'))
        self.assertEqual(mail.outbox, [])


class ProfileCase(BaseTest):
    """Shared by the tests of the profile: jan@test.sk is signed in, `make` saves a reservation with his address."""

    def setUp(self):
        super().setUp()
        cache.clear()
        self.addCleanup(cache.clear)
        self.owner = CustomUser.objects.create(email='jan@test.sk', username='jan')
        self.other = CustomUser.objects.create(email='iny@test.sk', username='iny')
        self.start = datetime.combine(next_weekday('Monday'), time(10))
        self.client.force_login(self.owner)

    def make(self, days=0, **fields):
        start = self.start + timedelta(days=days)
        return Reservation.objects.create(**{
            'name_surname': 'Ján Tajný', 'email': 'jan@test.sk', 'phone_number': '0900 123 456', 'worker': 'Roman', 'status': 'Schválená',
            'active': True, 'massage_name': '60 min masáž', 'datetime_from': start, 'datetime_to': start + timedelta(hours=1), **fields})

    def signed_in(self, user):
        client = Client()
        client.force_login(user)
        return client

    def rows(self, client=None):
        return (client or self.client).get('/api/my-reservations/').json()['reservations']

    def shown(self, client=None):
        return {row['id'] for row in self.rows(client)}

    def cancel(self, reservation, client=None):
        return (client or self.client).delete('/deactivate_reservation/', json.dumps({'reservation_id': reservation.id, 'reason': ''}),
                                              content_type='application/json')


class MyReservationsTests(ProfileCase):
    """The profile: only reservations made with the account, never the ones that just have the same e-mail."""

    def test_same_email_is_not_enough_to_see_or_cancel(self):
        found = [self.make(user=user) for user in (None, self.admin, self.other)]
        self.assertEqual(self.shown(), set())
        for reservation in found:
            self.assertEqual(self.cancel(reservation).status_code, 403)
        self.assertEqual(Reservation.objects.filter(status='Schválená', active=True).count(), 3)
        self.assertEqual(mail.outbox, [])

    def test_owner_sees_and_cancels_own_whatever_the_contact_is(self):
        mine = [self.make(user=self.owner), self.make(1, user=self.owner, email='firma@test.sk'), self.make(2, user=self.owner, email=None)]
        self.assertEqual(self.shown(), {r.id for r in mine})
        for reservation in mine:
            self.assertEqual(self.cancel(reservation).status_code, 200)
        self.assertEqual({row['status'] for row in self.rows()}, {'cancelled_by_client'})
        self.assertNotIn('Dôvod', ''.join(message.body for message in mail.outbox))
        self.assertEqual(self.shown(self.signed_in(self.other)), set())
        self.assertEqual(Client().get('/api/my-reservations/').status_code, 401)

    def test_superuser_may_still_cancel_any(self):
        self.assertEqual(self.cancel(self.make(user=self.owner), self.signed_in(self.admin)).status_code, 200)

    def test_answer_has_no_contact(self):
        self.make(user=self.owner, special_request='Bez hudby', personal_note='INTERNE')
        answer = self.client.get('/api/my-reservations/').content.decode()
        self.assertIn('Bez hudby', answer)
        self.assertNotRegex(json.dumps(json.loads(answer), ensure_ascii=False), r'Tajný|0900|jan@test\.sk|INTERNE')

    def test_whose_the_new_reservation_is(self):
        def user_after(client, slot):
            self.assertEqual(self.post('/create_reservation/', self.booking(timeSlot=slot), client).status_code, 200)
            return Reservation.objects.latest('id').user
        self.assertIsNone(user_after(Client(), '10:00'))
        self.assertEqual(user_after(self.client, '12:00'), self.owner)
        self.assertEqual(user_after(self.signed_in(self.admin), '14:00'), self.admin)  # never the client of that e-mail
        self.assertEqual(len(self.shown()), 1)


@override_settings(SITE_URL='https://web.test/')
class ClaimReservationsTests(ProfileCase):
    """Older reservations are attached only through the link from the mailbox of the account."""

    def ask(self, client=None):
        return self.post('/api/my-reservations/link/', {}, client)

    def token(self):
        """From the last e-mail, the same in the text and in the HTML part."""
        message = mail.outbox[-1]
        found = re.search(r'https://web\.test/profile/#pripojit=([\w:-]+)', message.body)
        self.assertIn(found.group(0), message.alternatives[0][0])
        return found.group(1)

    def attach(self, token, client=None):
        return self.post('/api/my-reservations/attach/', {'token': token}, client)

    def refused(self, token, client=None):
        response = self.attach(token, client)
        self.assertEqual((response.status_code, response.json()['error_code']), (400, 'INVALID_LINK'))
        self.assertTrue(response.json()['message_sk'] and response.json()['message_en'])

    def test_whole_way_from_the_email(self):
        guest, phoned = self.make(email='JAN@Test.sk'), self.make(-30, user=self.admin)
        theirs, elsewhere = self.make(1, user=self.other), self.make(2, email='xjan@test.sk')
        self.assertEqual(self.ask().json(), {'status': 'success'})
        self.assertEqual(mail.outbox[0].to, ['jan@test.sk'])
        token = self.token()

        for _ in range(2):
            self.assertEqual(self.client.get('/profile/').status_code, 200)
        self.assertEqual(self.client.get('/api/my-reservations/attach/', {'token': token}).status_code, 405)
        self.assertEqual(self.client.get('/api/my-reservations/link/').status_code, 405)
        self.assertEqual(self.shown(), set())

        self.assertEqual(self.attach(token).json(), {'status': 'success', 'attached': 2})
        self.assertEqual(self.shown(), {guest.id, phoned.id})
        self.assertEqual(self.attach(token).json(), {'status': 'success', 'attached': 0})
        self.assertEqual(self.shown(), {guest.id, phoned.id})
        theirs.refresh_from_db()
        elsewhere.refresh_from_db()
        self.assertEqual((theirs.user, elsewhere.user), (self.other, None))

        entry = AuditLog.objects.get(area='account')
        self.assertEqual((entry.summary, entry.changes), ('Pripojené staršie rezervácie k účtu: 2', ''))
        self.assertEqual(self.cancel(guest).status_code, 200)

    def test_answer_does_not_tell_whether_there_are_any(self):
        empty = self.ask()
        self.make()
        found = self.ask()
        self.assertEqual((empty.status_code, empty.content), (found.status_code, found.content))
        texts = [message.body.replace(re.search(r'#pripojit=[\w:-]+', message.body).group(0), '') for message in mail.outbox]
        self.assertEqual(texts[0], texts[1])

    def test_link_works_only_for_its_account_and_present_address(self):
        reservation = self.make()
        self.ask()
        token = self.token()
        self.assertEqual(self.attach(token, Client()).status_code, 401)
        self.assertEqual(self.ask(Client()).status_code, 401)
        self.refused(token, self.signed_in(self.other))
        self.assertEqual(self.attach(token, self.signed_in(self.admin)).status_code, 403)
        for broken in (None, '', 'x', token[:-1] + ('a' if token[-1] != 'a' else 'b'), 'x' + token, [token], {'a': 1}):
            self.refused(broken)
        with patch('django.core.signing.time.time', return_value=datetime.now().timestamp() + 59 * 60):
            self.assertEqual(self.attach(token).json()['attached'], 1)
        Reservation.objects.update(user=None)
        with patch('django.core.signing.time.time', return_value=datetime.now().timestamp() + 61 * 60):
            self.refused(token)
        CustomUser.objects.filter(pk=self.owner.pk).update(email='novy@test.sk')
        self.refused(token)
        reservation.refresh_from_db()
        self.assertIsNone(reservation.user)

    def test_link_survives_signing_in(self):
        self.owner.set_password('heslo-na-skusku')
        self.owner.save()
        self.make()
        client = Client()
        self.ask(self.signed_in(self.owner))
        self.assertEqual(self.post('/login_api/', {'email': 'jan@test.sk', 'password': 'heslo-na-skusku'}, client).status_code, 200)
        self.assertEqual(self.attach(self.token(), client).json()['attached'], 1)

    def test_similar_letters_are_another_address(self):
        from Roman.backend_funcs.claim_reservations import _same_address
        self.assertTrue(_same_address('Jan@Test.sk ', 'jan@test.sk'))
        for other in ('ján@test.sk', '\u212aan@test.sk', 'jan@test.sk.sk', '', None):
            self.assertFalse(_same_address(other, 'jan@test.sk' if other != '\u212aan@test.sk' else 'kan@test.sk'))

    def test_requests_are_limited_and_a_failure_is_admitted(self):
        with patch('Roman.backend_funcs.claim_reservations.EmailMultiAlternatives.send', side_effect=OSError('secret detail')), \
                self.assertLogs('Roman.backend_funcs.claim_reservations', 'ERROR') as logs:
            self.assertEqual(self.ask().json()['error_code'], 'EMAIL_FAILED')
        self.assertEqual(logs.output, ['ERROR:Roman.backend_funcs.claim_reservations:Claim reservations e-mail failed: OSError'])
        self.assertEqual([self.ask().status_code for _ in range(3)], [200, 200, 429])
        self.assertEqual(self.ask(self.signed_in(self.other)).status_code, 200)

    def test_only_with_csrf_token(self):
        strict = Client(enforce_csrf_checks=True)
        strict.force_login(self.owner)
        self.assertEqual((self.ask(strict).status_code, self.attach('x', strict).status_code), (403, 403))

    def test_attached_reservations_survive_every_way_of_deleting_the_account(self):
        def by_client(user):
            user.set_password('heslo-na-skusku')
            user.save()
            client = self.signed_in(user)
            client.post('/switch_language/en/')
            self.assertEqual(self.post('/api/delete-account/', {'password': 'heslo-na-skusku'}, client).status_code, 200)
            self.assertEqual(client.get('/api/bootstrap/').json()['language'], 'en')
        admin = self.signed_in(self.admin)
        ways = (by_client,
                lambda user: admin.delete(f'/api/admin/users/{user.id}/'),
                lambda user: admin.post(f'/admin/accounts/customuser/{user.id}/delete/', {'post': 'yes'}),
                lambda user: admin.post('/admin/accounts/customuser/', {'action': 'delete_selected', 'post': 'yes', '_selected_action': [user.id]}))
        reservation = self.make(email='p@test.sk')
        for way in ways:
            cache.clear()
            user = CustomUser.objects.create(email='p@test.sk', username='p')
            client = self.signed_in(user)
            self.ask(client)
            self.assertEqual(self.attach(self.token(), client).json()['attached'], 1)
            way(user)
            self.assertFalse(CustomUser.objects.filter(email='p@test.sk').exists())
            self.assertIsNone(Reservation.objects.get(id=reservation.id).user)


class ReservationNotesTests(BaseTest):
    """The internal note stays with the salon, the message for the client goes to cancellation_reason."""

    def setUp(self):
        super().setUp()
        self.owner = CustomUser.objects.create(email='jan@test.sk', username='jan@test.sk')
        self.client.force_login(self.admin)
        day = next_weekday('Monday')
        self.reservation = Reservation.objects.create(
            user=self.owner, name_surname='Ján Test', email='jan@test.sk', worker='Roman', status='Schválená', active=True, personal_note='INTERNE',
            datetime_from=datetime.combine(day, time(10)), datetime_to=datetime.combine(day, time(11)))

    def cancel(self, note):
        return self.client.delete('/deactivate_reservation_by_admin/', json.dumps({'id': self.reservation.id, 'note': note}),
                                  content_type='application/json')

    def html(self):
        message = mail.outbox[-1]
        return next(str(body) for body, kind in message.alternatives if kind == 'text/html')

    def test_cancelling_keeps_the_internal_note_and_sends_the_message_once(self):
        self.assertEqual(self.cancel('Ochorel som, <b>ozvem</b> sa').json()['status'], 'success')
        self.reservation.refresh_from_db()
        self.assertEqual((self.reservation.status, self.reservation.personal_note, self.reservation.cancellation_reason),
                         ('Zrušená Masérom', 'INTERNE', 'Ochorel som, <b>ozvem</b> sa'))
        self.assertIn('Ochorel som, &lt;b&gt;ozvem&lt;/b&gt; sa', self.html())
        self.assertEqual(mail.outbox[-1].body.count('Ochorel som, <b>ozvem</b> sa'), 1)
        self.assertNotIn('INTERNE', self.html())

    def test_empty_message_changes_no_note(self):
        self.assertEqual(self.cancel('').status_code, 200)
        self.reservation.refresh_from_db()
        self.assertEqual((self.reservation.personal_note, self.reservation.cancellation_reason), ('INTERNE', ''))
        self.assertNotIn('INTERNE', self.html())
        self.assertNotIn('Správa od salónu', self.html())

    def test_too_long_message_is_refused_not_cut(self):
        response = self.cancel('ž' * 255)
        self.assertEqual((response.status_code, response.json()['error_code']), (400, 'MESSAGE_TOO_LONG'))
        self.assertIn('254', response.json()['message_sk'])
        self.reservation.refresh_from_db()
        self.assertEqual((self.reservation.status, self.reservation.active), ('Schválená', True))
        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.cancel('ž' * 254).status_code, 200)

    def test_cancelled_reservation_keeps_the_first_reason(self):
        Reservation.objects.update(status='Zrušená zákazníkom', active=False, cancellation_reason='Klient nemôže')
        before = Reservation.objects.values().get()
        self.assertEqual(self.cancel('').json()['error_code'], 'ALREADY_CANCELLED')
        self.assertEqual(Reservation.objects.values().get(), before)
        self.assertEqual(mail.outbox, [])

    def test_client_never_gets_the_internal_note(self):
        self.assertEqual(self.post('/resend_confirmation/', {'id': self.reservation.id}).status_code, 200)
        self.assertNotIn('INTERNE', self.html() + str(mail.outbox[-1].attachments))
        self.post(f'/api/admin/reservations/{self.reservation.id}/update/', {'time_from': '12:00', 'notify': True})
        self.assertEqual(len(mail.outbox), 2)
        self.assertNotIn('INTERNE', self.html())
        page = Client().get(f'/approve_reservation_mail/{self.reservation.id}/?t={approve_token(self.reservation.id)}')
        self.assertNotContains(page, 'INTERNE')
        self.cancel('Dovidenia')
        client = Client()
        client.force_login(self.owner)
        response = client.get('/api/my-reservations/')
        self.assertNotIn('INTERNE', response.content.decode())
        row = response.json()['reservations'][0]
        self.assertNotIn('personal_note', row)
        self.assertEqual(row['cancellation_reason'], 'Dovidenia')
        self.assertEqual(client.get('/get_all_reservations_data/').status_code, 403)

    def test_confirmation_only_for_approved_reservation(self):
        for status, active in (('Čaká sa schválenie', False), ('Zrušená Masérom', False), ('Zrušená zákazníkom', False)):
            Reservation.objects.update(status=status, active=active)
            response = self.post('/resend_confirmation/', {'id': self.reservation.id})
            self.assertEqual((response.status_code, response.json()['error_code']), (409, 'NOT_APPROVED'))
            self.assertTrue(response.json()['message_sk'] and response.json()['message_en'])
        self.assertEqual(mail.outbox, [])
        Reservation.objects.update(status='Schválená', active=True)
        self.assertEqual(self.post('/resend_confirmation/', {'id': self.reservation.id}).status_code, 200)
        self.assertEqual(len(mail.outbox), 1)

    def test_reason_from_the_client_reaches_the_salon_once(self):
        client = Client()
        client.force_login(self.owner)
        data = {'reservation_id': self.reservation.id, 'reason': 'x' * 255}
        self.assertEqual(client.delete('/deactivate_reservation/', json.dumps(data), content_type='application/json').status_code, 400)
        data['reason'] = 'Ochorel som'
        self.assertEqual(client.delete('/deactivate_reservation/', json.dumps(data), content_type='application/json').status_code, 200)
        self.assertEqual(mail.outbox[-1].body.count('Ochorel som'), 1)


@override_settings(SITE_URL='https://web.test/', MAIN_EMAIL='salon@test.sk')
class ReservationEmailTests(BaseTest):
    """What the client and the salon get by e-mail; every kind goes through the action that sends it."""

    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        self.reservation = Reservation.objects.create(
            name_surname='Anna Nováková', email='anna@test.sk', phone_number='0900 123 456', massage_name='60 min masáž', worker='Roman',
            status='Schválená', active=True, special_request='Bolí ma chrbát', personal_note='INTERNE', created_at=datetime(2026, 12, 29, 14, 47),
            datetime_from=datetime(2099, 1, 15, 10), datetime_to=datetime(2099, 1, 15, 11))  # Thursday

    def set(self, **fields):
        Reservation.objects.update(**fields)

    def waiting(self):
        self.set(status='Čaká sa schválenie', active=False)

    def parts(self):
        """The last e-mail: subject, text and HTML; checks what holds for all of them."""
        message = mail.outbox[-1]
        html, kind = message.alternatives[0]
        self.assertEqual((len(message.alternatives), kind, len(message.to)), (1, 'text/html', 1))
        self.assertNotRegex(message.subject, r'[\r\n]')
        self.assertNotIn('INTERNE', message.subject + message.body + html + str(message.attachments))
        self.assertNotRegex(html, r'<img|fonts\.googleapis|gradient|\{[#%]')
        for colour in ('#0b5755', '#fffaf4', '#efe8dc'):  # the common frame
            self.assertIn(f'background:{colour}', html)
        links = [link.replace('&amp;', '&') for link in re.findall(r'href="([^"]*)"', html)]
        for link in links:
            self.assertRegex(link, r'^(https?://|tel:\+?\d+$|mailto:)')
            if link.startswith('http'):
                self.assertIn(link, message.body)  # the whole address is in the text part too
        self.assertNotRegex(message.body, r'&(amp|lt|gt|quot|#)')
        return message.subject, message.body, html

    def attachments(self):
        return [(name, kind.split(';')[0]) for name, _, kind in mail.outbox[-1].attachments]

    def approve_by_link(self):
        return Client().post(f'/approve_reservation_mail/{self.reservation.id}/?t={approve_token(self.reservation.id)}')

    def cancel(self, note=''):
        return self.client.delete('/deactivate_reservation_by_admin/', json.dumps({'id': self.reservation.id, 'note': note}),
                                  content_type='application/json')

    def move(self, **changes):
        return self.post(f'/api/admin/reservations/{self.reservation.id}/update/', {'notify': True, **changes})

    def assertAll(self, needles, *haystacks):
        for needle in needles:
            for haystack in haystacks:
                self.assertIn(needle, haystack)

    def test_confirmation_is_the_same_from_every_place(self):
        seen = set()
        for prepare, send in ((self.waiting, lambda: self.post('/approve_reservation/', {'id': self.reservation.id})),
                              (self.waiting, self.approve_by_link),
                              (lambda: None, lambda: self.post('/resend_confirmation/', {'id': self.reservation.id}))):
            prepare()
            self.assertEqual(send().status_code, 200)
            subject, text, html = self.parts()
            self.assertEqual((subject, mail.outbox[-1].to), ('Rezervácia potvrdená: št 15. 1. o 10:00 / Confirmed', ['anna@test.sk']))
            self.assertEqual(self.attachments(), [('rezervacia.ics', 'text/calendar')])
            seen.add(text)
        self.assertEqual((len(mail.outbox), len(seen)), (3, 1))
        self.assertAll(['Rezervácia je potvrdená', 'štvrtok 15. 1. 2099', '10:00 – 11:00', '60 min masáž · Roman', 'Matice Slovenskej 6, Vlčince, 010 08 Žilina',
                        'Pridať do Google kalendára', 'Potrebujete zmenu? Zavolajte: ', '+421 902 442 280', 'Your reservation is confirmed.',
                        'Thursday 15 January 2099, 10:00 – 11:00, 60 min massage, Roman.', 'Need a change? Call ', 'rezervacia.ics',
                        'Rezervované 29. 12. 2026 o 14:47 na meno Anna Nováková, 0900 123 456, anna@test.sk.', 'Vaša poznámka: Bolí ma chrbát',
                        'Na tento e-mail neodpovedajte.', 'salonaminask@gmail.com'], text, html)
        for absent in ('+421 948 953 841', 'Pôvodne', 'čaká na potvrdenie', 'Správa od salónu', 'vymažte'):
            self.assertNotIn(absent, text + html)

    def test_admin_booking_is_confirmed_to_the_client(self):
        self.post('/create_reservation/', self.booking(note='INTERNE'))
        subject, text, _ = self.parts()
        self.assertRegex(subject, r'^Rezervácia potvrdená: po \d+\. \d+\. o 10:00 / Confirmed$')
        self.assertEqual(mail.outbox[-1].to, ['jan@test.sk'])
        self.assertNotIn('Vaša poznámka', text)
        self.post('/create_reservation/', self.booking(email='', timeSlot='14:00'))
        self.assertEqual(len(mail.outbox), 1)

    def test_change_shows_the_previous_time(self):
        self.assertTrue(self.move(date='2099-01-16', time_from='14:30', worker='Evka').json()['client_email'] == 'sent')
        subject, text, html = self.parts()
        self.assertEqual(subject, 'Zmena rezervácie: pi 16. 1. o 14:30 / Changed')
        self.assertEqual((mail.outbox[-1].to, self.attachments()), (['anna@test.sk'], [('rezervacia.ics', 'text/calendar')]))
        self.assertAll(['Vaša rezervácia sa zmenila', 'piatok 16. 1. 2099', '14:30 – 15:30', 'Pôvodne: štvrtok 15. 1. 2099, 10:00 – 11:00, Roman',
                        'Previously: Thursday 15 January 2099, 10:00 – 11:00, Roman.', '60 min masáž · Evka', '+421 948 953 841',
                        'Ak ste si pôvodný termín uložili do kalendára, vymažte ho.', 'please delete it.'], text, html)
        self.assertNotIn('čaká na potvrdenie', text + html)
        self.waiting()
        self.move(time_from='16:00')
        _, text, html = self.parts()
        self.assertAll(['Rezervácia ešte čaká na potvrdenie.', 'It is still awaiting confirmation.'], text, html)
        self.move(time_from='17:00', notify=False)
        self.move(name_surname='Anna Malá')
        self.assertEqual(len(mail.outbox), 2)

    def test_cancellation_by_the_salon(self):
        self.cancel('Ochorel som.\nZavolám <i>zajtra</i>.')
        subject, text, html = self.parts()
        self.assertEqual((subject, mail.outbox[-1].to, self.attachments()), ('Rezervácia zrušená: št 15. 1. o 10:00 / Cancelled', ['anna@test.sk'], []))
        self.assertAll(['Rezervácia je zrušená', 'štvrtok 15. 1. 2099', 'Your reservation has been cancelled.', 'Vybrať nový termín', 'Choose another time',
                        'https://web.test/reservation/', 'Správa od salónu', 'Message from the salon', 'vymažte ho', '+421 902 442 280'], text, html)
        self.assertIn('Ochorel som.\nZavolám <i>zajtra</i>.', text)
        self.assertIn('Ochorel som.<br>Zavolám &lt;i&gt;zajtra&lt;/i&gt;.', html)
        self.assertNotIn('calendar.google.com', text + html)

    def test_new_reservation_for_the_salon(self):
        client = Client()
        self.assertEqual(self.post('/create_reservation/', self.booking(
            nameSurname='Ján\r\nBcc: x@test.sk <b>Test</b>', note='Prosím <script>x</script>'), client).status_code, 200)
        self.assertEqual([m.to for m in mail.outbox], [['salon@test.sk'], ['jan@test.sk']])
        mail.outbox.pop()  # the one for the client has its own test
        subject, text, html = self.parts()
        made = Reservation.objects.exclude(id=self.reservation.id).get()
        day = made.datetime_from
        self.assertEqual(subject, f'Nová rezervácia (Roman): po {day.day}. {day.month}. o 10:00, Ján Bcc: x@test.sk <b>Test</b>')
        self.assertEqual(self.attachments(), [('rezervacia.ics', 'text/calendar')])
        self.assertTrue(mail.outbox[-1].message().as_bytes())  # headers are accepted
        self.assertAll(['Nová rezervácia čaká na schválenie', '10:00 – 11:00', '60 min masáž · Roman', '0900123456', 'jan@test.sk', 'Všetky rezervácie',
                        'https://web.test/all_reservations/', 'Schválenie potvrdíte na ďalšej stránke, potom klientovi odíde e-mail.', 'Vytvorené ', 'Pridať do Google kalendára'], text, html)
        self.assertIn('Poznámka klienta: Prosím <script>x</script>', text)
        self.assertAll(['Prosím &lt;script&gt;x&lt;/script&gt;', '&lt;b&gt;Test&lt;/b&gt;', 'href="tel:0900123456"'], html)
        self.assertNotRegex(html, r'<script|<b>')
        self.assertLess(html.index('Schváliť rezerváciu'), html.index('Pridať do Google kalendára'))
        link = re.search(r'https://web\.test(/approve_reservation_mail/\S+)', text).group(1)
        self.assertEqual(Client().get(link).status_code, 200)
        made.refresh_from_db()
        self.assertFalse(made.active)
        self.assertEqual(Client().post(link).status_code, 200)
        made.refresh_from_db()
        self.assertTrue(made.active)

    def test_client_is_told_the_reservation_was_received(self):
        signed_in = Client()
        signed_in.force_login(CustomUser.objects.create(email='jan@test.sk', username='jan@test.sk'))
        for client, slot in ((Client(), '10:00'), (signed_in, '14:00')):
            mail.outbox.clear()
            self.assertEqual(self.post('/create_reservation/', self.booking(
                timeSlot=slot, nameSurname='Kúpte lacno', note='cudzia reklama', phone='0999 888 777'), client).status_code, 200)
            self.assertEqual(sorted(m.to[0] for m in mail.outbox), ['jan@test.sk', 'salon@test.sk'])
            subject, text, html = self.parts()
            self.assertEqual((mail.outbox[-1].to, self.attachments()), (['jan@test.sk'], []))
            self.assertRegex(subject, rf'^Rezervácia prijatá, čaká na potvrdenie: po \d+\. \d+\. o {slot} / Received$')
            self.assertAll(['Rezerváciu sme prijali', 'Termín ešte čaká na potvrdenie. Keď ho potvrdíme, pošleme vám ďalší e-mail.',
                            'We have received your reservation. It is still awaiting confirmation; we will send you another e-mail once it is confirmed.',
                            f'{slot} – ', '60 min masáž · Roman', 'Matice Slovenskej 6', 'Potrebujete zmenu? Zavolajte: ', '+421 902 442 280',
                            'Ak ste si rezerváciu nerobili, dajte nám vedieť na ', 'salonaminask@gmail.com'], text, html)
            self.assertNotRegex(subject + text + html, 'potvrdená|Kúpte|reklama|0999|calendar.google|rezervacia.ics|kalendár|approve_reservation|It is still awaiting confirmation[.]')

    def test_failure_of_one_email_does_not_stop_the_other(self):
        send = EmailMultiAlternatives.send
        for failing, other, slot in (('salon@test.sk', 'jan@test.sk', '10:00'), ('jan@test.sk', 'salon@test.sk', '14:00')):
            def fake(message, *args, **kwargs):
                if message.to == [failing]:
                    raise OSError('down')
                return send(message, *args, **kwargs)
            mail.outbox.clear()
            with patch.object(EmailMultiAlternatives, 'send', fake), self.assertLogs('Roman.backend_funcs.emails', 'ERROR'):
                response = self.post('/create_reservation/', self.booking(timeSlot=slot), Client())
            self.assertEqual((response.status_code, response.json()['client_email']), (200, 'failed' if failing == 'jan@test.sk' else 'sent'))
            self.assertEqual([m.to for m in mail.outbox], [[other]])
        self.assertEqual(Reservation.objects.count(), 3)

    def test_received_goes_to_one_address_at_most_five_times_a_day(self):
        Reservation.objects.update(email='JAN@test.sk', user=self.admin, created_at=datetime.now())  # by the admin, does not count
        old = Reservation.objects.create(name_surname='B', email='jan@test.sk', worker='Roman', status='Schválená', datetime_from=datetime(2020, 1, 1, 10),
                                         datetime_to=datetime(2020, 1, 1, 11), created_at=datetime.now() - timedelta(hours=25))
        day = next_weekday('Monday')
        def book(number, client=None, **fields):
            mail.outbox.clear()
            date = (day + timedelta(days=7 * (number // 4))).strftime('%Y-%m-%d')
            response = self.post('/create_reservation/', self.booking(selectedDate=date, timeSlot=f'{9 + 2 * (number % 4):02}:00', **fields), client or Client())
            self.assertEqual(response.status_code, 200, response.content)
            return response.json()['client_email'], sorted(m.to[0].lower() for m in mail.outbox)
        for number in range(5):
            self.assertEqual(book(number, email='Jan@Test.sk' if number % 2 else 'jan@test.sk'), ('sent', ['jan@test.sk', 'salon@test.sk']))
        self.assertEqual(book(5, email='jan@TEST.sk'), ('limited', ['salon@test.sk']))
        self.assertEqual(book(6, email='iny@test.sk')[0], 'sent')
        self.assertEqual(book(7, self.client), ('sent', ['jan@test.sk']))  # the admin's booking is confirmed anyway
        made = Reservation.objects.filter(email__iexact='jan@test.sk', active=False).exclude(id=old.id)
        self.assertEqual(made.count(), 6)
        mail.outbox.clear()
        self.assertEqual(self.post('/approve_reservation/', {'id': made.first().id}).json()['client_email'], 'sent')
        made.exclude(status='Schválená').update(created_at=datetime.now() - timedelta(hours=25))
        self.assertEqual(book(8)[0], 'sent')

    def test_cancellation_by_the_client(self):
        owner = CustomUser.objects.create(email='anna@test.sk', username='anna@test.sk')
        self.client.force_login(owner)
        self.set(name_surname='Veľmi dlhé meno ' * 9, user=owner)
        response = self.client.delete('/deactivate_reservation/', json.dumps({'reservation_id': self.reservation.id, 'reason': ''}), content_type='application/json')
        self.assertEqual(response.status_code, 200)
        subject, text, html = self.parts()
        name = subject.removeprefix('Zrušená rezervácia (Roman): št 15. 1. o 10:00, ')
        self.assertTrue(name.startswith('Veľmi dlhé meno') and name.endswith('…') and len(name) <= 40, subject)
        self.assertEqual((mail.outbox[-1].to, self.attachments()), (['salon@test.sk'], []))
        self.assertAll(['Klient zrušil rezerváciu', 'štvrtok 15. 1. 2099', '0900 123 456', 'https://web.test/all_reservations/'], text, html)
        for absent in ('Dôvod', 'Schváliť', 'approve_reservation_mail', 'calendar.google.com'):
            self.assertNotIn(absent, text + html)

    def test_missing_details_leave_no_empty_places(self):
        self.set(phone_number=None, special_request=None, massage_name=None)
        self.move(time_from='12:00')
        _, text, html = self.parts()
        self.assertIn('na meno Anna Nováková, anna@test.sk.', text)
        self.assertAll(['Masáž · Roman', '12:00 – 13:00, Massage, Roman.'], text, html)
        self.assertNotRegex(text + html, r'None|poznámka|, ,')

    def test_contact_from_the_admin_panel_is_used(self):
        contact = content_store.get_section('contact')
        contact.update(address='Nová 1', city='Žilina', email='novy@test.sk', maps_url='/mapa', phones=[{'label': 'Recepcia', 'number': '041 / 555 66'},
                                                                                                          {'label': 'Masér Róman', 'number': '0911 222 333'}])
        content_store.save_section('contact', contact)
        self.post('/resend_confirmation/', {'id': self.reservation.id})
        _, text, html = self.parts()
        self.assertAll(['Nová 1, Žilina', 'novy@test.sk', '0911 222 333'], text, html)
        self.assertNotRegex(text + html, r'Matice Slovenskej 6|salonaminask|902 442|555 66|/mapa')
        self.set(worker='Evka')  # without a phone of her own: all of them
        self.post('/resend_confirmation/', {'id': self.reservation.id})
        _, text, html = self.parts()
        self.assertIn('Recepcia 041 / 555 66, Masér Róman 0911 222 333', text)
        self.assertIn('href="tel:04155566"', html)
        contact['phones'] = []
        content_store.save_section('contact', contact)
        self.post('/resend_confirmation/', {'id': self.reservation.id})
        self.assertNotIn('Zavolajte', self.parts()[1])

    def test_links_carry_nothing_dangerous(self):
        self.set(email='a@test.sk?bcc=x@test.sk', phone_number='javascript:1')
        SiteContent.objects.create(section='contact', data=json.dumps({'maps_url': 'javascript:alert(1)', 'email': '"><b>@test.sk'}))
        for kind in emails.KINDS:
            built = emails.build_reservation_email(kind, Reservation.objects.get())
            self.assertNotRegex(built['html'], r'href="javascript|\?bcc=x@test\.sk"|"><b>')

    def test_failure_keeps_the_reservation_and_leaks_nothing(self):
        self.waiting()
        for broken in ('Roman.backend_funcs.emails.render_to_string', 'Roman.backend_funcs.emails.EmailMultiAlternatives.send'):
            with patch(broken, side_effect=RuntimeError('tajné ?t=podpis')), self.assertLogs('Roman.backend_funcs.emails', 'ERROR') as log:
                self.assertEqual(self.post('/create_reservation/', self.booking(), Client()).status_code, 200)
                self.assertEqual(self.approve_by_link().status_code, 200)
                self.assertEqual(self.post('/resend_confirmation/', {'id': self.reservation.id}).status_code, 500)
                self.assertEqual(self.move(time_from='12:00').json()['client_email'], 'failed')
                self.assertEqual(self.cancel().json()['status'], 'success')
            self.assertEqual(len(log.output), 6)
            self.assertNotRegex(''.join(log.output), 'tajné|podpis|Anna|anna@')
            self.assertEqual(Reservation.objects.get(id=self.reservation.id).status, 'Zrušená Masérom')
            Reservation.objects.exclude(id=self.reservation.id).delete()
            self.set(status='Čaká sa schválenie', active=False, datetime_from=datetime(2099, 1, 15, 10), datetime_to=datetime(2099, 1, 15, 11))
        self.assertEqual(mail.outbox, [])

    def test_new_kind_needs_only_texts_and_one_call(self):
        kind = {'to': 'client', 'subject': 'Skúška: {when}', 'heading': 'Skúšobný nadpis', 'heading_en': 'Test heading.'}
        self.waiting()
        with patch.dict(emails.KINDS, {'skuska': kind}):
            self.assertTrue(emails.send_reservation_email('skuska', Reservation.objects.get()))
        subject, text, html = self.parts()
        self.assertEqual((subject, self.attachments()), ('Skúška: št 15. 1. o 10:00', []))
        self.assertAll(['Skúšobný nadpis', 'Test heading.', 'Rezervácia ešte čaká na potvrdenie.', 'štvrtok 15. 1. 2099'], text, html)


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

    def test_cancellation_and_change_tell_whether_the_email_left(self):
        cancel = lambda r: self.client.delete('/deactivate_reservation_by_admin/', json.dumps({'id': r.id, 'note': 'Prepáčte'}), content_type='application/json').json()['client_email']
        move = lambda **data: self.post(f'/api/admin/reservations/{self.b.id}/update/', data).json()['client_email']
        self.assertEqual(move(time_from='14:00', notify=True), 'none')
        Reservation.objects.update(email='a@test.sk')
        self.assertEqual((move(time_from='15:00'), move(personal_note='x', notify=True)), ('', ''))  # not asked for, nothing moved
        self.assertEqual((move(time_from='14:00', notify=True), cancel(self.a)), ('sent', 'sent'))
        with patch.object(EmailMultiAlternatives, 'send', side_effect=OSError('down')), self.assertLogs('Roman.backend_funcs.emails', 'ERROR'):
            self.assertEqual((move(time_from='15:00', notify=True), cancel(self.b)), ('failed', 'failed'))

    def test_list_upcoming_past_and_waiting(self):
        now = datetime.now().replace(microsecond=0)
        Reservation.objects.all().delete()
        def make(name, hours, state='Schválená', created=0):
            return Reservation.objects.create(name_surname=name, worker='Roman', status=state, active=state == 'Schválená', datetime_from=now + timedelta(hours=hours),
                                              datetime_to=now + timedelta(hours=hours + 1), created_at=now - timedelta(hours=created))
        make('dávno', -50), make('teraz', -0.5), make('ďalej', 90, 'Čaká sa schválenie', 5), make('skoro', 5), make('zrušená', 3, 'Zrušená zákazníkom')
        for i in range(3):
            make(f'nová {i}', 100 + i, 'Čaká sa schválenie', 3 - i)
        make('zmeškaná', -30, 'Čaká sa schválenie')
        def names(**params):
            data = self.client.get('/get_all_reservations_data/', params).json()
            return [r['name_surname'] for r in data['reservations']], data
        upcoming, data = names(when='upcoming', order='asc')
        self.assertEqual(upcoming, ['teraz', 'skoro', 'ďalej', 'nová 0', 'nová 1', 'nová 2'])
        self.assertEqual((data['waiting']['count'], [r['name_surname'] for r in data['waiting']['latest']]), (4, ['nová 2', 'nová 1', 'nová 0']))
        self.assertEqual(names(when='past', order='desc')[0], ['zmeškaná', 'dávno'])
        self.assertEqual(names(when='upcoming', status='Zrušená')[0], ['zrušená'])
        self.assertEqual(len(names(order='asc')[0]), 9)  # without "when" everything, as before
        first, second = (names(when='upcoming', order='asc', max_per_page='4', page=page) for page in (1, 2))
        self.assertEqual((first[0] + second[0], first[1]['pagination']['total_pages']), (upcoming, 2))
        self.assertGreater(names(max_per_page='9999')[1]['pagination']['files_per_page'], 0)
        self.assertEqual(names(max_per_page='x')[1]['pagination'], names()[1]['pagination'])

    def test_empty_day_in_calendar_knows_the_next_reservation(self):
        day = self.a.datetime_from.date()
        calendar = lambda shift, **more: self.client.get('/api/admin/calendar/', {'start': day + timedelta(days=shift), 'end': day + timedelta(days=shift), **more}).json()['next']
        self.assertEqual(calendar(-1), f'{day}T10:00:00')
        self.assertEqual(calendar(-1, worker='Evka'), f'{day}T13:00:00')
        self.assertEqual((calendar(1), calendar(-400)), ('', f'{day}T10:00:00'))
        Reservation.objects.filter(id=self.a.id).update(status='Zrušená Masérom', active=False)
        self.assertEqual(calendar(-1), f'{day}T13:00:00')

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

    def test_reservations_survive_the_account_in_django_admin(self):
        def account(name):
            return CustomUser.objects.create(email=f'{name}@test.sk', username=name)
        one, two, booking_admin = account('jeden'), account('dva'), account('tri')
        for reservation, user in ((self.a, one), (self.b, two)):
            Reservation.objects.filter(id=reservation.id).update(user=user)
        self.assertEqual(self.client.post(f'/admin/accounts/customuser/{one.id}/delete/', {'post': 'yes'}).status_code, 302)
        self.client.post('/admin/accounts/customuser/', {'action': 'delete_selected', 'post': 'yes', '_selected_action': [two.id, booking_admin.id]})
        self.assertEqual(list(CustomUser.objects.all()), [self.admin])
        self.assertEqual(Reservation.objects.filter(user=None).count(), 2)


class ClientKnowledgeTests(BaseTest):
    """What the detail of a reservation knows about the client, "did not come" and corrections of what is over."""

    def setUp(self):
        super().setUp()
        self.staff = Client()
        self.staff.force_login(self.admin)
        self.owner = CustomUser.objects.create(email='jana@test.sk', username='jana@test.sk')
        self.now = self.visit(-1, personal_note='', user=self.owner)

    def visit(self, days, name='Jana Nová', email='jana@test.sk', phone='0900 111 222', **fields):
        start = datetime.now().replace(microsecond=0) + timedelta(days=days, hours=-2)
        data = {'worker': 'Roman', 'status': 'Schválená', 'active': True, 'massage_name': '60 min masáž', 'consent_at': start, **fields}
        return Reservation.objects.create(name_surname=name, email=email, phone_number=phone, datetime_from=start, datetime_to=start + timedelta(hours=1), **data)

    def detail(self, r=None):
        return self.staff.get(f'/api/admin/reservations/{(r or self.now).id}/').json()

    def no_show(self, r, value=True, client=None):
        response = self.post(f'/api/admin/reservations/{r.id}/no-show/', {'value': value}, client=client or self.staff)
        r.refresh_from_db()
        return response

    def test_three_last_notes_of_the_same_person(self):
        self.visit(-90, personal_note='štvrtá')
        self.visit(-60, email=None, phone='+421900111222', name='Nová Jana', personal_note='tretia')
        self.visit(-40)  # nothing written
        self.visit(-30, personal_note='druhá', special_request='od klientky')
        self.visit(-20, personal_note='Neprišiel · prvá')
        self.visit(-10, status='Zrušená zákazníkom', active=False, special_request='zrušená')
        self.visit(9, personal_note='budúca')
        self.visit(-5, name='Karol Nový', email=None, personal_note='manžel')  # the same phone at home
        self.visit(-4, email='ina@test.sk', phone='0911 000 000', personal_note='menovkyňa')
        data = self.detail()
        self.assertEqual([(n['personal_note'], n['special_request'], n['no_show'], n['name']) for n in data['notes']],
                         [('prvá', '', True, ''), ('druhá', 'od klientky', False, ''), ('tretia', '', False, '')])
        self.assertEqual(len(data['history']), 8)
        self.assertEqual([h['name_surname'] for h in data['history'] if not h['same_name']], ['Karol Nový'])
        self.assertNotIn('menovkyňa', json.dumps(data, ensure_ascii=False))
        Reservation.objects.filter(name_surname='Jana Nová').exclude(id=self.now.id).delete()
        self.assertEqual([(n['personal_note'], n['name']) for n in self.detail()['notes']], [('tretia', ''), ('manžel', 'Karol Nový')])

    def test_without_a_contact_only_the_same_name_without_a_contact(self):
        bare = self.visit(-3, email=None, phone=None)
        self.assertEqual((self.detail(bare)['history'], self.detail(bare)['notes']), ([], []))
        self.visit(-9, name='jana nová', email='', phone='', personal_note='tá istá')
        self.assertEqual([n['personal_note'] for n in self.detail(bare)['notes']], ['tá istá'])
        AlreadyMadeReservation.objects.create(name_surname='Jana Nová', email='jana@test.sk')
        client = self.detail(bare)['client']  # an e-mail must not go to somebody else of the same name
        self.assertEqual((client['email'], client['saved']), ('', {'email': 'jana@test.sk', 'phone': ''}))

    def test_client_for_the_next_appointment(self):
        client = lambda: self.detail()['client']
        self.assertEqual({k: client()[k] for k in ('name_surname', 'email', 'phone', 'next', 'saved')},
                         {'name_surname': 'Jana Nová', 'email': 'jana@test.sk', 'phone': '0900 111 222', 'next': None, 'saved': None})
        saved = AlreadyMadeReservation.objects.create(name_surname='Jana Nová', email='JANA@test.sk', phone_number='+421 900 111 222')
        self.assertIsNone(client()['saved'])  # only written differently
        AlreadyMadeReservation.objects.filter(id=saved.id).update(phone_number='0900 999 999')
        self.assertEqual((client()['phone'], client()['saved']['phone']), ('0900 111 222', '0900 999 999'))
        Reservation.objects.filter(id=self.now.id).update(phone_number=None)
        self.assertEqual((client()['phone'], client()['saved']), ('0900 999 999', None))
        AlreadyMadeReservation.objects.filter(id=saved.id).update(email='ina@test.sk')
        self.assertEqual((client()['phone'], client()['saved']), ('', None))
        ahead = self.visit(20)
        self.visit(10, name='Karol Nový')
        self.assertEqual(client()['next']['date'], ahead.datetime_from.strftime('%Y-%m-%d'))

    def test_did_not_come_keeps_the_note_and_can_be_taken_back(self):
        for note in ('', 'Chodí pravidelne.'):
            Reservation.objects.filter(id=self.now.id).update(personal_note=note)
            before = Reservation.objects.values().get(id=self.now.id)
            for _ in range(2):  # a double tap writes it once
                self.assertEqual(self.no_show(self.now).json()['reservation']['no_show'], True)
            self.assertEqual(self.now.personal_note, f'Neprišiel · {note}' if note else 'Neprišiel')
            self.assertEqual(self.no_show(self.now, False).status_code, 200)
            self.assertEqual(Reservation.objects.values().get(id=self.now.id), before)
        self.assertEqual(mail.outbox, [])
        self.assertNotIn('Chodí', ''.join(AuditLog.objects.values_list('summary', flat=True)) + ''.join(AuditLog.objects.values_list('changes', flat=True)))

    def test_did_not_come_is_refused(self):
        Reservation.objects.filter(id=self.now.id).update(personal_note='x' * 189)
        response = self.no_show(self.now)
        self.assertEqual((response.status_code, response.json()['error_code'], self.now.personal_note), (400, 'NOTE_TOO_LONG', 'x' * 189))
        self.assertIn('201 znakov', response.json()['message_sk'])
        for r in (self.visit(5), self.visit(-2, status='Čaká sa schválenie', active=False), self.visit(-2, status='Zrušená Masérom', active=False)):
            self.assertEqual((self.no_show(r).status_code, r.personal_note), (409, None))
        self.assertEqual(self.post(f'/api/admin/reservations/{self.now.id}/no-show/', {'value': 'áno'}, client=self.staff).status_code, 400)
        self.assertEqual(self.no_show(self.now, client=Client()).status_code, 403)

    def test_notes_reach_only_the_superuser(self):
        secret = 'TAJNE-ZDRAVIE'
        self.visit(-30, personal_note=secret, user=self.owner)
        ahead = self.visit(5, personal_note=secret, user=self.owner, status='Čaká sa schválenie', active=False)
        self.no_show(self.now)
        self.assertIn(secret, json.dumps(self.detail()))
        owner, clerk = Client(), Client()
        owner.force_login(self.owner)
        clerk.force_login(CustomUser.objects.create(email='s@test.sk', username='s@test.sk', is_staff=True))
        pages = ['/api/bootstrap/', '/api/reservation-bootstrap/', '/api/my-reservations/', '/api/admin-calendar/', '/get_all_reservations_data/', '/api/admin/reservations/', '/api/admin/dashboard/',
                 '/api/admin/calendar/', '/api/admin/history/', '/api/admin/reservations/export/', f'/api/admin/reservations/{self.now.id}/', f'/approve_reservation_mail/{ahead.id}/?t={approve_token(ahead.id)}',
                 '/profile/', f'/sprava/rezervacie/nova?po={self.now.id}']
        for client in (Client(), owner, clerk):
            for page in pages:
                body = client.get(page).content.decode()
                self.assertNotIn(secret, body, page)
                self.assertNotIn('Neprišiel', body, page)
        with self.assertNoLogs(level='WARNING'):  # nor in a log, nor in an e-mail
            self.post('/approve_reservation/', {'id': ahead.id}, client=self.staff)
            self.staff.delete('/deactivate_reservation_by_admin/', json.dumps({'id': ahead.id, 'note': 'Prepáčte'}), content_type='application/json')
        self.assertEqual(len(mail.outbox), 2)
        for message in mail.outbox:
            self.assertNotIn(secret, ' '.join([message.subject, message.body, *(str(body) for body, _ in message.alternatives), *(str(file) for file in message.attachments)]))

    def test_what_is_over_can_be_corrected_without_an_email(self):
        waiting = self.visit(-2, status='Čaká sa schválenie', active=False)
        approved = self.post('/approve_reservation/', {'id': waiting.id}, client=self.staff).json()
        cancelled = self.staff.delete('/deactivate_reservation_by_admin/', json.dumps({'id': self.now.id, 'note': ''}), content_type='application/json').json()
        self.assertEqual((approved['client_email'], cancelled['client_email']), ('past', 'past'))
        waiting.refresh_from_db(), self.now.refresh_from_db()
        self.assertEqual((waiting.status, self.now.status), ('Schválená', 'Zrušená Masérom'))
        resend = self.post('/resend_confirmation/', {'id': waiting.id}, client=self.staff)
        self.assertEqual((resend.status_code, resend.json()['error_code']), (409, 'RESERVATION_PAST'))
        moved = self.post(f'/api/admin/reservations/{waiting.id}/update/', {'time_from': '05:00', 'notify': True}, client=self.staff)
        self.assertEqual(moved.json()['client_email'], 'past')
        self.assertEqual(mail.outbox, [])
        listed = {r['id']: r['is_past'] for r in self.staff.get('/get_all_reservations_data/').json()['reservations']}
        self.assertEqual(listed, {str(waiting.id): True, str(self.now.id): True})

    def test_badge_of_a_registered_client(self):
        self.assertTrue(self.detail()['reservation']['has_account'])
        self.assertFalse(self.detail(self.visit(3, user=self.admin))['reservation']['has_account'])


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


class TimeOffTests(BaseTest):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        self.day = next_weekday('Monday')

    def off(self, days=0, worker='Roman', start=None, end=None):
        return TurnedOffDay.objects.create(worker=worker, date=self.day + timedelta(days=days), whole_day=start is None, time_from=start, time_to=end)

    def add(self, client=None, **data):
        return self.post('/add_turned_off_day/', {'workers': ['Roman'], 'date_from': self.day.isoformat(), 'date_to': self.day.isoformat(), 'whole_day': True, **data}, client)

    def remove(self, *ids, client=None):
        return (client or self.client).delete('/delete_turned_off_days/', json.dumps({'ids': ids}), content_type='application/json')

    def slots(self, day=None, worker='Roman'):
        return self.post('/check_available_slots/', {'worker': worker, 'selectedDate': (day or self.day).isoformat()}, Client()).json()['available_slots']

    def stored(self):
        return sorted(TurnedOffDay.objects.values_list('worker', 'date', 'whole_day', 'time_from', 'time_to'), key=str)

    def summaries(self, action):
        return list(AuditLog.objects.filter(area='days_off', action=action).order_by('id').values_list('summary', flat=True))

    def test_only_the_superuser(self):
        off = self.off()
        undo = self.remove(self.off(1).id).json()['undo']
        ordinary = Client()
        ordinary.force_login(CustomUser.objects.create(email='a@test.sk', username='a@test.sk', is_staff=True))
        self.assertEqual(self.post('/create_reservation/', self.booking(selectedDate=(self.day + timedelta(days=1)).isoformat()), Client()).status_code, 200)
        for client in (Client(), ordinary):
            for response in (self.remove(off.id, client=client), self.add(client, date_to=(self.day + timedelta(days=1)).isoformat(), check_reservations=True), self.post('/restore_turned_off_days/', {'undo': undo}, client),
                             client.delete('/delete_turned_off_day/', json.dumps({'turnedOffDayId': off.id}), content_type='application/json')):
                self.assertEqual(response.status_code, 403)
                self.assertNotIn('Ján Test', response.content.decode())
        self.assertEqual(TurnedOffDay.objects.get(), off)

    def test_deleting_more_does_not_mind_what_is_gone(self):
        first, second, stays = self.off(), self.off(1, start=time(9), end=time(10)), self.off(2)
        gone = self.off(3)
        gone_id = gone.id
        gone.delete()
        answer = self.remove(first.id, second.id, gone_id).json()
        self.assertEqual((answer['deleted'], answer['missing']), (2, 1))
        self.assertEqual(TurnedOffDay.objects.get(), stays)
        again = self.remove(first.id).json()
        self.assertEqual((again['deleted'], again['missing'], again['undo']), (0, 1, ''))

    def test_undo_puts_back_exactly_the_same(self):
        rows = [self.off(), self.off(1), self.off(2), self.off(1), self.off(1, 'Evka', time(8), time(12, 15)), self.off(1, 'Roman', time(9), time(10))]
        before = self.stored()
        undo = self.remove(*[row.id for row in rows]).json()['undo']
        self.assertEqual(self.stored(), [])
        self.assertEqual(self.post('/restore_turned_off_days/', {'undo': undo}).json()['restored'], 6)
        self.assertEqual(self.stored(), before)
        self.assertEqual(self.post('/restore_turned_off_days/', {'undo': undo}).json()['restored'], 0)  # a second tap doubles nothing
        self.assertEqual(self.stored(), before)
        day = f'{self.day:%d. %m. %Y}'
        self.assertIn(f'Odstránené voľno – Roman: {day} – {self.day + timedelta(days=2):%d. %m. %Y} (celý deň)', self.summaries('delete'))
        self.assertEqual([s.split(' – ', 1)[1] for s in self.summaries('delete')], [s.split(' – ', 1)[1] for s in self.summaries('restore')])

    def test_undo_does_not_double_what_was_added_meanwhile(self):
        undo = self.remove(self.off().id).json()['undo']
        self.assertEqual(self.add().json()['created'], 1)
        self.assertEqual(self.post('/restore_turned_off_days/', {'undo': undo}).json()['restored'], 0)
        self.assertEqual(TurnedOffDay.objects.count(), 1)
        # one of two identical ones: exactly the one comes back
        twin = self.off()
        undo = self.remove(twin.id).json()['undo']
        self.post('/restore_turned_off_days/', {'undo': undo})
        self.assertEqual(TurnedOffDay.objects.count(), 2)

    def test_altered_or_old_undo_is_refused(self):
        undo = self.remove(self.off().id).json()['undo']
        for bad in (undo[:-2] + 'xx', '', None, 5):
            response = self.post('/restore_turned_off_days/', {'undo': bad})
            self.assertEqual((response.status_code, response.json()['error_code']), (400, 'UNDO_EXPIRED'))
        with patch('django.core.signing.time.time', return_value=datetime.now().timestamp() + 25 * 3600):
            self.assertEqual(self.post('/restore_turned_off_days/', {'undo': undo}).status_code, 400)
        self.assertEqual(TurnedOffDay.objects.count(), 0)

    def test_adding_for_both_and_never_twice(self):
        until = (self.day + timedelta(days=2)).isoformat()
        self.off(1)
        answer = self.add(workers=['Roman', 'Evka'], date_to=until).json()
        self.assertEqual((answer['created'], answer['existing']), (5, 1))
        self.assertEqual(self.add(workers=['Roman', 'Evka'], date_to=until).json()['created'], 0)
        self.assertEqual(self.add(workers=None, worker='Evka', whole_day=False, time_from='09:00', time_to='10:00').json()['created'], 1)
        self.assertEqual(TurnedOffDay.objects.count(), 7)

    def test_reservations_in_that_time_are_shown_first(self):
        self.assertEqual(self.post('/create_reservation/', self.booking(), Client()).status_code, 200)  # Roman 10:00 - 11:00
        part = {'whole_day': False, 'check_reservations': True}
        for other in ({'workers': ['Evka'], 'check_reservations': True}, {**part, 'time_from': '11:00', 'time_to': '12:00'}, {**part, 'time_from': '09:00', 'time_to': '10:00'}):
            self.assertEqual(self.add(**other).status_code, 200, other)
        TurnedOffDay.objects.all().delete()
        for hit in ({'check_reservations': True}, {**part, 'time_from': '10:45', 'time_to': '12:00'}, {'workers': ['Roman', 'Evka'], 'check_reservations': True}):
            response = self.add(**hit)
            self.assertEqual((response.status_code, response.json()['error_code']), (409, 'HAS_RESERVATIONS'))
            found, = response.json()['reservations']
            self.assertEqual((found['date'], found['time_from'], found['time_to'], found['name_surname'], found['worker'], found['waiting']),
                             (self.day.isoformat(), '10:00', '11:00', 'Ján Test', 'Roman', True))
        self.assertEqual(TurnedOffDay.objects.count(), 0)
        before = Reservation.objects.values().get()
        self.assertEqual(self.add().json()['created'], 1)  # decided to add it anyway
        self.assertEqual(Reservation.objects.values().get(), before)
        Reservation.objects.update(status='Zrušená zákazníkom', active=False)
        self.assertEqual(self.add(date_to=(self.day + timedelta(days=1)).isoformat(), check_reservations=True).status_code, 200)

    def test_wrong_input_is_refused_in_both_languages(self):
        part = {'whole_day': False, 'time_from': '10:00', 'time_to': '12:00'}
        answers = [self.add(**bad) for bad in (
            {'workers': ['Peter']}, {'workers': None}, {'workers': 'Roman'}, {'date_from': ''}, {'date_from': '30.2.2027'}, {'date_from': 5}, {'date_to': '2020-01-01'}, {'date_to': '2099-01-01'},
            {**part, 'time_to': ''}, {**part, 'time_to': '25:00'}, {**part, 'time_to': '12:00\n'}, {**part, 'time_to': '10:00'})]
        answers += [self.remove(*bad) for bad in ((), ('x',), (True,), (-1,), (None,), ('9' * 30,))]
        answers += [self.client.post(url, raw, content_type='application/json') for url in ('/add_turned_off_day/', '/restore_turned_off_days/', '/save_settings/') for raw in ('{', '[]')]
        answers += [self.post('/save_settings/', {'selected_days_roman': bad}) for bad in ('Monday', ['Pondelok'], ['Monday', 'pondelok'])]
        for response in answers:
            data = response.json()
            self.assertEqual(response.status_code, 400, data)
            self.assertTrue(data['message_sk'] and data['message_en'] and data['message_sk'] != data['message_en'], data)
        self.assertEqual(TurnedOffDay.objects.count(), 0)
        self.assertEqual(self.client.get('/add_turned_off_day/').status_code, 405)

    def test_offered_times_follow_the_time_off(self):
        free = self.slots()
        self.assertIn('09:00', free)
        self.add()
        self.assertEqual(self.slots(), [])
        undo = self.remove(TurnedOffDay.objects.get().id).json()['undo']
        self.assertEqual(self.slots(), free)
        self.post('/restore_turned_off_days/', {'undo': undo})
        self.assertEqual(self.slots(), [])
        self.remove(TurnedOffDay.objects.get().id)
        self.add(whole_day=False, time_from='10:00', time_to='13:00')
        partly = self.slots()
        self.assertFalse([slot for slot in partly if '10:00' <= slot < '13:00'])
        self.assertEqual([slot for slot in free if slot >= '13:00'], [slot for slot in partly if slot >= '13:00'])

    def test_days_are_stored_the_same_in_both_languages(self):
        from viewer.models import ConfigEntry
        # The page sends the names of WEEK (static/vue/utils/schedule.js), made from DAY_KEYS; only the labels are translated.
        source = (settings.BASE_DIR / 'static/vue/utils/dates.js').read_text(encoding='utf-8')
        keys = re.findall(r"'(\w+)'", re.search(r'DAY_KEYS = \[(.*?)\]', source, re.S).group(1))
        names = [key.capitalize() for key in keys[1:] + keys[:1]]
        self.assertEqual(names, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'])
        messages = (settings.BASE_DIR / 'static/vue/messages.js').read_text(encoding='utf-8')
        for label in ('Pondelok', 'Nedeľa', 'Monday', 'Sunday'):
            self.assertRegex(messages, rf"(monday|sunday): '{label}'")

        stored = []
        for language in ('sk', 'en'):
            self.client.cookies['django_language'] = language
            response = self.post('/save_settings/', {'selected_days_roman': names[1:5], 'time_from_roman_tuesday': '09:30'})
            self.assertEqual(response.status_code, 200, response.content)
            stored.append((ConfigEntry.objects.get(section='settings-roman', key='working_days').value, ConfigEntry.objects.get(section='settings-roman', key='tuesday_starting_hour').value))
        self.assertEqual(stored[0], stored[1])
        self.assertEqual(stored[0], ("['Tuesday', 'Wednesday', 'Thursday', 'Friday']", '09:30'))
        self.assertEqual(self.slots(), [])  # Monday is off
        self.assertEqual(self.slots(self.day + timedelta(days=1))[0], '09:30')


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


class RegistrationTests(BaseTest):
    PASSWORD = 'dlhe-heslo-1'

    def register(self, **overrides):
        data = {'name': 'Alžbeta', 'surname': 'Testovacia', 'email': 'klient@test.sk', 'phone_number': '0900 123 456',
                'password': self.PASSWORD, 'consent': True}
        return self.post('/registration/', {**data, **overrides}, Client())

    def test_long_email_can_register_and_sign_in(self):
        email = 'alzbeta.kralovicova-novotna@velmidlhadomena.example.com'
        self.assertEqual(self.register(email=email).status_code, 200)
        user = CustomUser.objects.get(email=email)
        self.assertLessEqual(len(user.username), 30)
        # the same first 30 characters are still another account
        self.assertEqual(self.register(email=email + '.sk').status_code, 200)
        self.assertEqual(self.post('/login_api/', {'email': email, 'password': self.PASSWORD}).status_code, 200)
        self.assertEqual(self.client.get('/api/bootstrap/').json()['user']['email'], email)

    def test_too_long_values_are_explained(self):
        for field, limit, text in (('name', 30, 'Meno a priezvisko môžu mať najviac 30 znakov.'),
                                   ('surname', 30, 'Meno a priezvisko môžu mať najviac 30 znakov.'),
                                   ('phone_number', 30, 'Telefónne číslo je príliš dlhé.')):
            response = self.register(**{field: '1' * (limit + 1)})
            self.assertEqual((response.status_code, response.json()['message_sk']), (400, text))
            self.assertTrue(response.json()['message_en'])
        response = self.register(email='a' * 250 + '@b.sk')
        self.assertEqual((response.status_code, response.json()['message_sk']), (400, 'E-mail je príliš dlhý.'))
        self.assertFalse(CustomUser.objects.filter(is_superuser=False).exists())
        longest = {'name': 'Ž' * 30, 'surname': 'Ž' * 30, 'phone_number': '1' * 30, 'email': 'a' * 249 + '@b.sk'}
        self.assertEqual(self.register(**longest).status_code, 200)

    def account(self, email, password=PASSWORD, **fields):
        user = CustomUser(email=email, username='x', name='K', surname='T', **fields)
        user.set_password(password)
        user.save()
        return user

    def sign_in(self, email, password=PASSWORD):
        """E-mail of the account signed in, or the code of the refusal."""
        client = Client()
        response = self.post('/login_api/', {'email': email, 'password': password}, client)
        state = client.get('/api/bootstrap/').json()
        self.assertEqual(state['is_authenticated'], response.status_code == 200)
        return state['user']['email'] if response.status_code == 200 else response.json()['error_code']

    def test_letter_case_of_the_email_does_not_matter(self):
        self.register(email='Klient@test.sk')
        for email in ('Klient@test.sk', 'klient@test.sk', ' KLIENT@TEST.SK '):
            self.assertEqual(self.sign_in(email), 'Klient@test.sk')
            again = self.register(email=email)
            self.assertEqual((again.status_code, again.json()['error_code']), (400, 'EMAIL_EXISTS'))
        self.assertEqual(self.sign_in('klient@test.sk', 'ine-heslo-1'), 'WRONG_PASSWORD')
        self.assertEqual(self.sign_in('klient2@test.sk'), 'NO_ACCOUNT')
        self.assertEqual(self.sign_in('klient_test.sk'), 'NO_ACCOUNT')
        self.assertEqual(CustomUser.objects.get(is_superuser=False).email, 'Klient@test.sk')

    def test_exact_address_wins_and_nobody_is_guessed(self):
        self.account('Klient@test.sk')
        self.account('klient@test.sk', 'druhe-heslo-2')
        self.assertEqual(self.sign_in('Klient@test.sk'), 'Klient@test.sk')
        self.assertEqual(self.sign_in('klient@test.sk', 'druhe-heslo-2'), 'klient@test.sk')
        self.assertEqual(self.sign_in('klient@test.sk'), 'WRONG_PASSWORD')  # the password of the other one
        self.assertEqual({self.sign_in('KLIENT@test.sk', p) for p in (self.PASSWORD, 'druhe-heslo-2')}, {'NO_ACCOUNT'})
        self.assertEqual(self.register(email='KLIENT@test.sk').json()['error_code'], 'EMAIL_EXISTS')

    def test_blocked_account_is_never_signed_in(self):
        self.account('Klient@test.sk', is_active=False)
        self.assertEqual({self.sign_in(email) for email in ('Klient@test.sk', 'klient@test.sk')}, {'WRONG_PASSWORD'})
        self.account('klient@test.sk')
        self.assertEqual(self.sign_in('klient@test.sk'), 'klient@test.sk')
        self.assertEqual(self.sign_in('Klient@test.sk'), 'WRONG_PASSWORD')  # not the other one instead

    def test_similar_letters_are_another_account(self):
        similar = self.account('kliént@test.sk')
        with patch.object(CustomUser.objects, 'filter', return_value=[similar]):  # what MySQL finds for 'klient'
            self.assertEqual(self.sign_in('klient@test.sk'), 'NO_ACCOUNT')
        with patch.object(CustomUser.objects, 'create', side_effect=IntegrityError):  # and its unique index refuses it
            self.assertEqual(self.register(email='klient@test.sk').json()['error_code'], 'EMAIL_EXISTS')
        self.assertEqual(self.sign_in('kliént@test.sk'), 'kliént@test.sk')

    def test_language_stays_after_signing_out(self):
        self.register()
        self.client.post('/switch_language/en/')
        self.post('/login_api/', {'email': 'klient@test.sk', 'password': self.PASSWORD})
        self.assertRedirects(self.client.get('/logout/'), '/')
        state = self.client.get('/api/bootstrap/').json()
        self.assertEqual((state['is_authenticated'], state['language']), (False, 'en'))
        self.assertContains(self.client.get('/'), '<html lang="en">')


@patch('Roman.backend_funcs.password_reset._in_background', lambda func, *args: func(*args))
class PasswordResetTests(BaseTest):
    PASSWORD = 'stare-heslo-1'
    NEW_PASSWORD = 'nove-heslo-22'

    def setUp(self):
        super().setUp()
        cache.clear()
        self.addCleanup(cache.clear)
        self.user = CustomUser.objects.create_user(username='k', email='Klient@test.sk', password=self.PASSWORD, name='K', surname='T')

    def ask(self, email='klient@test.sk', client=None):
        return self.post('/api/password-reset/', {'email': email}, client)

    def link(self):
        """uid and token from the last e-mail, the same in the text and in the HTML part."""
        message = mail.outbox[-1]
        found = re.search(r'https://web\.test/nove-heslo/#([\w-]+)\.([\w-]+)', message.body)
        self.assertIn(found.group(0), message.alternatives[0][0])
        return {'uid': found.group(1), 'token': found.group(2)}

    def confirm(self, link, password=NEW_PASSWORD, client=None):
        return self.post('/api/password-reset/confirm/', {**link, 'password': password}, client)

    def sign_in(self, password, client=None):
        return self.post('/login_api/', {'email': self.user.email, 'password': password}, client)

    @override_settings(SITE_URL='https://web.test/')
    def test_whole_way_from_the_email(self):
        elsewhere = Client()
        self.assertEqual(self.sign_in(self.PASSWORD, elsewhere).status_code, 200)
        self.client.post('/api/password-reset/', json.dumps({'email': 'klient@test.sk'}), content_type='application/json', HTTP_HOST='testserver',
                         HTTP_X_FORWARDED_HOST='utocnik.test')
        self.assertEqual(mail.outbox[0].to, ['Klient@test.sk'])
        link = self.link()

        # opening the page and checking the link does not use it up
        self.assertEqual(self.client.get('/nove-heslo/').status_code, 200)
        for _ in range(2):
            self.assertEqual(self.post('/api/password-reset/check/', link).json(), {'status': 'success', 'email': 'Klient@test.sk'})
        short = self.confirm(link, 'kratke1')
        self.assertEqual((short.status_code, short.json()['error_code']), (400, 'PASSWORD_TOO_SHORT'))

        self.assertEqual(self.confirm(link).status_code, 200)
        self.assertFalse(elsewhere.get('/api/bootstrap/').json()['is_authenticated'])
        self.assertEqual(self.confirm(link, 'este-ine-heslo').json()['error_code'], 'INVALID_LINK')
        self.assertEqual(self.post('/api/password-reset/check/', link).json()['error_code'], 'INVALID_LINK')
        self.assertEqual(self.sign_in(self.PASSWORD).status_code, 400)
        self.assertEqual(self.sign_in(self.NEW_PASSWORD).status_code, 200)

        entry = AuditLog.objects.get(area='account', action='update')
        self.assertNotIn(link['token'], entry.summary + entry.changes)

    def test_answer_does_not_tell_whether_the_account_exists(self):
        CustomUser.objects.create_user(username='n', email='neaktivny@test.sk', password=self.PASSWORD, is_active=False)
        answers = [self.ask(), self.ask('nikto@test.sk'), self.ask('neaktivny@test.sk')]
        self.assertEqual(len(mail.outbox), 1)
        with patch('Roman.backend_funcs.password_reset.EmailMultiAlternatives.send', side_effect=OSError('secret detail')), \
                self.assertLogs('Roman.backend_funcs.password_reset', 'ERROR') as logs:
            answers.append(self.ask())
        self.assertEqual({(a.status_code, a.content) for a in answers}, {(200, answers[0].content)})
        self.assertEqual(logs.output, ['ERROR:Roman.backend_funcs.password_reset:Password reset e-mail failed: OSError'])

    def test_repeated_requests_are_limited_the_same_way_for_everybody(self):
        for email in ('klient@test.sk', 'nikto@test.sk'):
            self.assertEqual([self.ask(e).status_code for e in (email, email.upper(), email, email)], [200, 200, 200, 429])
        self.assertEqual(self.ask().content, self.ask('nikto@test.sk').content)
        self.assertEqual(len(mail.outbox), 3)

    @override_settings(SITE_URL='https://web.test')
    def test_expired_foreign_and_broken_links(self):
        self.ask()
        link = self.link()
        with patch.object(PasswordResetTokenGenerator, '_now', return_value=datetime.now() + timedelta(minutes=59)):
            self.assertEqual(self.post('/api/password-reset/check/', link).status_code, 200)
        with patch.object(PasswordResetTokenGenerator, '_now', return_value=datetime.now() + timedelta(minutes=61)):
            self.assertEqual(self.confirm(link).json()['error_code'], 'INVALID_LINK')
        admin_uid = urlsafe_base64_encode(str(self.admin.pk).encode())
        big_uid = urlsafe_base64_encode(b'9' * 40)
        for broken in ({}, {'uid': 'x', 'token': 'y'}, {**link, 'uid': admin_uid}, {**link, 'uid': big_uid}, {**link, 'uid': '__'}, {**link, 'token': None}):
            self.assertEqual(self.confirm(broken).json()['error_code'], 'INVALID_LINK')
        CustomUser.objects.filter(pk=self.user.pk).update(is_active=False)
        self.assertEqual(self.confirm(link).json()['error_code'], 'INVALID_LINK')
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password(self.PASSWORD))

    @override_settings(SITE_URL='https://web.test')
    def test_own_session_ends_but_the_language_stays(self):
        self.sign_in(self.PASSWORD)
        self.client.post('/switch_language/en/')
        self.ask()
        self.assertEqual(self.confirm(self.link()).status_code, 200)
        state = self.client.get('/api/bootstrap/').json()
        self.assertEqual((state['is_authenticated'], state['language']), (False, 'en'))

    def test_only_posts_with_csrf_token(self):
        strict = Client(enforce_csrf_checks=True)
        for url in ('/api/password-reset/', '/api/password-reset/check/', '/api/password-reset/confirm/'):
            self.assertEqual(self.client.get(url).status_code, 405)
            self.assertEqual(self.post(url, {'email': 'klient@test.sk'}, strict).status_code, 403)
        for bad in ('[]', 'x', '{"email": ["a@b.sk"]}', '{"email": "bez-zavinaca"}'):
            self.assertEqual(self.client.post('/api/password-reset/', bad, content_type='application/json').status_code, 400)
        self.assertEqual(mail.outbox, [])

    def test_page_does_not_leak_its_address(self):
        self.assertEqual(self.client.get('/nove-heslo/').headers['Referrer-Policy'], 'same-origin')


class OutageTests(BaseTest):
    """When something fails, the website says it and nothing is lost."""

    def setUp(self):
        super().setUp()
        self.staff = Client()
        self.staff.force_login(self.admin)

    def test_500_page_in_both_languages(self):
        client = Client(raise_request_exception=False)
        with patch('viewer.views.render', side_effect=RuntimeError('tajne')):
            page = client.get('/reservation/')
            self.assertContains(page, 'Na webe nastala chyba', status_code=500)
            self.assertNotContains(page, 'tajne', status_code=500)
            client.post('/switch_language/en/')
            page = client.get('/reservation/')
            self.assertContains(page, '<html lang="en">', status_code=500)
            self.assertContains(page, 'Try again</a>', status_code=500)
            self.assertNotContains(page, 'Skúsiť', status_code=500)
            self.assertEqual(page['Referrer-Policy'], 'no-referrer')

    def test_500_page_without_the_database_and_the_request(self):
        from viewer.views import server_error
        with self.assertNumQueries(0):
            page = server_error(None)
        for text in ('Na webe nastala chyba', 'Something went wrong'):  # the language is not known then
            self.assertContains(page, text, status_code=500)
        client = Client(raise_request_exception=False)
        client.post('/switch_language/en/')
        with patch('django.contrib.sessions.backends.db.SessionStore.load', side_effect=OperationalError):
            self.assertContains(client.get('/'), 'Something went wrong', status_code=500)

    def test_page_says_what_to_do_before_the_scripts_come(self):
        contact = content_store.get_section('contact')
        contact['phones'] = [{'label': 'Salón', 'number': '0900 111 222'}]
        content_store.save_section('contact', contact)
        page = self.client.get('/')
        for text in ('Načítavam…', 'Web sa zatiaľ nenačítal', 'Skúsiť znova', 'href="tel:0900111222"'):
            self.assertContains(page, text)
        self.client.post('/switch_language/en/')
        page = self.client.get('/')
        self.assertContains(page, 'The website has not loaded yet')
        self.assertNotContains(page, 'Skúsiť')
        with patch('viewer.views.get_content', side_effect=OperationalError), self.assertLogs('viewer.views', 'ERROR'):
            self.assertContains(Client().get('/'), 'href="tel:+421902442280"')  # the phones the website started with

    def test_too_long_internal_note_is_refused_not_cut(self):
        r = Reservation.objects.create(name_surname='A', worker='Roman', status='Schválená', active=True, personal_note='pôvodná',
                                       datetime_from=datetime.now(), datetime_to=datetime.now() + timedelta(hours=1))
        save = lambda note: self.post('/add_personal_note/', {'id': r.id, 'note': note}, self.staff)
        refused = save('č' * 201)
        self.assertEqual((refused.status_code, refused.json()['error_code']), (400, 'NOTE_TOO_LONG'))
        self.assertIn('201', refused.json()['message_sk'])
        self.assertIn('201', refused.json()['message_en'])
        r.refresh_from_db()
        self.assertEqual(r.personal_note, 'pôvodná')
        self.assertEqual(save('č' * 200).status_code, 200)
        r.refresh_from_db()
        self.assertEqual(r.personal_note, 'č' * 200)
        self.assertEqual(self.post('/add_personal_note/', {'id': r.id, 'note': 'x'}).status_code, 403)

    def test_calendar_tells_the_truth_about_the_past(self):
        midnight = datetime.combine(datetime.now().date(), time())
        def make(name, days, state='Schválená'):
            Reservation.objects.create(name_surname=name, worker='Roman', status=state, active=state == 'Schválená',
                                       datetime_from=midnight + timedelta(days=days), datetime_to=midnight + timedelta(days=days, hours=1))
        make('dnes ráno', 0), make('včera', -1), make('čakala', -2, 'Čaká sa schválenie'), make('zrušená', -1, 'Zrušená zákazníkom')
        make('pred 60 dňami', -60), make('staršia', -61), make('zajtra', 1)
        Reservation.objects.update(massage_name='60 min masáž', special_request='Slabší tlak', personal_note='Začať krkom')
        data = self.staff.get('/api/admin-calendar/').json()
        self.assertLessEqual({'massage_name': '60 min masáž', 'special_request': 'Slabší tlak', 'personal_note': 'Začať krkom'}.items(), data['events'][0]['extendedProps'].items())
        self.assertEqual({e['title'] for e in data['events']}, {'dnes ráno', 'včera', 'čakala', 'pred 60 dňami', 'zajtra'})
        self.assertEqual(data['first_day'], (midnight - timedelta(days=60)).strftime('%Y-%m-%d'))
        with self.assertNumQueries(3):  # session, user, reservations
            self.staff.get('/api/admin-calendar/')
        client = Client()
        self.assertEqual(client.get('/api/admin-calendar/').status_code, 401)
        client.force_login(CustomUser.objects.create(email='k@test.sk', username='k@test.sk'))
        self.assertEqual(client.get('/api/admin-calendar/').status_code, 403)

    def test_two_admins_saving_at_the_same_moment_lose_nothing(self):
        from Roman.backend_funcs import settings_view, system_config
        self.post('/save_settings/', {'files_per_page': 30}, self.staff)  # everything is stored from now on
        before = system_config.config_dict()

        def other_admin_is_faster(*args):
            with patch.object(settings_view, 'save_config', system_config.save_config):
                self.assertEqual(self.post('/save_settings/', {'days_ahead_roman': 11}, self.staff).status_code, 200)
            system_config.save_config(*args)

        with patch.object(settings_view, 'save_config', side_effect=other_admin_is_faster):
            self.assertEqual(self.post('/save_settings/', {'days_ahead_evka': 22}, self.staff).status_code, 200)
        before['settings-roman']['days_ahead'], before['settings-evka']['days_ahead'] = '11', '22'
        self.assertEqual(system_config.config_dict(), before)

    def test_two_clients_at_the_same_moment_get_one_time(self):
        find, waiting = TurnedOffDay.objects.filter, [1]
        def somebody_is_faster(**filters):  # asked after the check that the time is free
            if waiting:
                waiting.pop()
                self.assertEqual(self.post('/create_reservation/', self.booking(nameSurname='Prvá')).status_code, 200)
            return find(**filters)
        with patch.object(TurnedOffDay.objects, 'filter', side_effect=somebody_is_faster):
            second = self.post('/create_reservation/', self.booking(nameSurname='Druhá', timeSlot='10:30'))
        self.assertEqual((second.status_code, second.json()['error_code']), (409, 'TIME_SLOT_TAKEN'))
        self.assertEqual(Reservation.objects.get().name_surname, 'Prvá')
        self.assertEqual(len(mail.outbox), 2)  # only about the first one


@override_settings(CONFIG_INI_PATH=CONFIG)
class ParallelRequestsTests(TransactionTestCase):
    """gunicorn handles more requests at once in threads of one process, so nothing in a module may belong to one of them."""

    def test_settings_are_not_shared(self):
        from Roman.backend_funcs import general, system_config
        from viewer import views
        user = SimpleNamespace(is_authenticated=True, is_superuser=True)

        def slow(original):  # the others are in the middle of their work meanwhile
            def run(*args):
                sleep(.004)
                return original(*args)
            return run

        def ask(number):
            view = (general.settings_bootstrap, views.get_all_reservations_data)[number % 2]
            request = RequestFactory().get('/')
            request.user, request.session = user, {}
            try:
                response = view(request)
                return number % 2, response.status_code, response.content
            finally:
                connection.close()

        with (patch.object(system_config, 'config_dict', slow(system_config.config_dict)),
              patch.object(general, 'parse_working_days', slow(general.parse_working_days)), ThreadPoolExecutor(8) as pool):
            answers = list(pool.map(ask, range(80)))
        self.assertEqual({(view, status) for view, status, _ in answers}, {(0, 200), (1, 200)})
        self.assertEqual(len({answer[2] for answer in answers}), 2)  # everybody gets the same

    def test_no_parser_is_kept_in_a_module(self):
        for file in [settings.BASE_DIR / 'viewer/views.py', *(settings.BASE_DIR / 'Roman/backend_funcs').glob('*.py')]:
            self.assertNotRegex(file.read_text(encoding='utf-8'), r'(?m)^\w+ = (configparser\.ConfigParser|load_config)\(', file.name)


class LanguageTests(BaseTest):
    """The website is whole in both languages: the dictionary, the answers of the server and the pages outside the Vue app."""
    VUE = settings.BASE_DIR / 'static' / 'vue'

    @classmethod
    def dictionary(cls):
        """messages.js as {'sk': {'nav.home': 'Domov', …}, 'en': {…}}."""
        texts, path = {'sk': {}, 'en': {}}, []
        source = (cls.VUE / 'messages.js').read_text(encoding='utf-8')
        for name, group, _, text, end in re.findall(r"""//.*|'?([\w-]+)'?:\s*(?:(\{)|(['"`])((?:\\.|(?!\3).)*)\3)|(\})""", source):
            if group:
                path.append(name)
            elif end:
                path = path[:-1]
            elif name:
                key = '.'.join([*path[1:], name])
                assert key not in texts[path[0]], f'{key} is there twice'
                texts[path[0]][key] = text
        return texts

    def scripts(self, admin=True):
        """[(name, code without comments)] of everything that uses the dictionary."""
        for file in sorted(self.VUE.rglob('*.js')):
            if file.name != 'messages.js' and (admin or 'admin' not in file.relative_to(self.VUE).parts):
                code = re.sub(r'/\*.*?\*/|<!--.*?-->|(?<![:\'"])//[^\n]*', '', file.read_text(encoding='utf-8'), flags=re.S)
                yield file.name, code

    def test_every_text_is_in_both_languages(self):
        texts = self.dictionary()
        self.assertGreater(len(texts['sk']), 300)
        self.assertEqual(set(texts['sk']) ^ set(texts['en']), set())
        parts = {lang: {key: sorted(re.findall(r'\{\w+\}', text)) for key, text in found.items()} for lang, found in texts.items()}
        self.assertEqual({key for key in parts['sk'] if parts['sk'][key] != parts['en'][key]}, set())
        self.assertEqual([key for lang in texts for key, text in texts[lang].items() if not text.strip()], [])

    def test_used_keys_exist(self):
        keys = set(self.dictionary()['sk'])
        groups = {key.split('.')[0] for key in keys}
        used = 0
        for name, code in self.scripts():
            for literal in re.findall(r"""['`]((?:%s)\.[\w.]+(?:\$\{|(?=['`])))""" % '|'.join(groups), code):
                used += 1
                start = literal.removesuffix('${')
                known = literal in keys or start.endswith('.') and any(key.startswith(start) for key in keys)
                self.assertTrue(known, f'{name}: {literal}')
            for literal in re.findall(r"""\b(?:t|tt)\(\s*['"]([^'"]+)['"]""", code):
                self.assertTrue(literal in keys or literal.endswith('.') and any(key.startswith(literal) for key in keys), f'{name}: {literal}')
        self.assertGreater(used, 300)

    def test_public_pages_have_no_text_outside_the_dictionary(self):
        # The name of the salon, the stored (always Slovak) values and the search for them
        allowed = r'Masáže Vlčince|masáž|systém|Čaká sa schválenie|Schválená|Zrušená zákazníkom|Zrušená Masérom|Zrušená'
        for name, code in self.scripts(admin=False):
            if name == 'main.js':
                code = re.sub(r".*admin: true.*|.*Správa webu.*", '', code)
            left = re.findall(r'.*[áäčďéíľĺňóôŕšťúýžÁČĎÉÍĽŇÓŠŤÚÝŽ].*', re.sub(allowed, '', code))
            self.assertEqual(left, [], name)
            self.assertEqual(re.findall(r".*=== 'en'\s*\?\s*'[A-Z].*", code), [], name)

    def test_server_says_everything_in_both_languages(self):
        files = [settings.BASE_DIR / 'viewer' / 'views.py', *(settings.BASE_DIR / 'Roman' / 'backend_funcs').glob('*.py')]
        checked = 0
        for file in files:
            slovak_only = file.name == 'admin_api.py'  # the administration
            for node in ast.walk(ast.parse(file.read_text(encoding='utf-8'))):
                if not isinstance(node, ast.Dict):
                    continue
                values = {getattr(key, 'value', None): getattr(value, 'value', None) for key, value in zip(node.keys, node.values)}
                if 'status' not in values and 'message_sk' not in values and 'message_en' not in values:
                    continue
                where = f'{file.name}:{node.lineno}'
                self.assertNotIn('message', values, where)
                if values.get('status') == 'error' or 'message_sk' in values or 'message_en' in values:
                    checked += 1
                    self.assertIn('message_sk', values, where)
                    if not slovak_only:
                        self.assertIn('message_en', values, where)
        self.assertGreater(checked, 60)

    def test_stored_statuses_stay_slovak(self):
        page = (self.VUE / 'views' / 'AllReservationsView.js').read_text(encoding='utf-8')
        listed = re.findall(r"\['([^']*)', 'admin\.\w+'\]", page)
        self.assertLessEqual({*CANCELLED_STATUSES, 'Schválená', 'Čaká sa schválenie'}, set(listed))

    def test_pages_from_the_email_follow_the_language(self):
        self.assertEqual(self.post('/create_reservation/', self.booking()).status_code, 200)
        r = Reservation.objects.get()
        url = f'/approve_reservation_mail/{r.id}/?t={approve_token(r.id)}'
        term = emails.term_parts(r.datetime_from, r.datetime_to, r.worker)
        self.assertContains(self.client.get(url), 'Schváliť rezerváciu?')  # the first visit is Slovak
        self.client.post('/switch_language/en/')
        page = self.client.get(url)
        for text in ('<html lang="en">', 'Approve the reservation?', term['date_en'], 'Approve the reservation</button>'):
            self.assertContains(page, text)
        self.assertNotContains(page, 'rezerváci')
        done = self.client.post(url)
        self.assertContains(done, 'The reservation is approved')
        self.assertNotContains(done, 'rezerváci')
        self.assertContains(self.client.get('/approve_reservation_mail/999999/'), 'Reservation not found', status_code=404)
        self.assertContains(self.client.get(f'/approve_reservation_mail/{r.id}/?t=x'), 'The approval link is not valid', status_code=403)

    def test_unknown_address(self):
        self.assertContains(self.client.get('/neexistuje/'), 'Stránka sa nenašla', status_code=404)
        self.client.post('/switch_language/en/')
        self.assertContains(self.client.get('/neexistuje/'), 'Page not found', status_code=404)
        self.assertContains(self.client.get('/'), '<html lang="en">')
        self.assertContains(self.client.get('/sprava/rozvrh'), '<html lang="sk">')
        with patch('django.contrib.sessions.backends.db.SessionStore.load', side_effect=OperationalError):
            self.assertContains(self.client.get('/neexistuje/'), 'Stránka sa nenašla', status_code=404)

    def test_massages_are_found_by_more_names(self):
        self.post('/create_reservation/', self.booking())
        Reservation.objects.update(massage_name='Klasická masáž')
        self.client.force_login(CustomUser.objects.create(email='s@test.sk', username='s@test.sk', is_superuser=True))
        found = lambda *names: self.client.get('/get_all_reservations_data/', {'type': names}).json()['pagination']['total_files']
        self.assertEqual([found(), found(''), found('masáž'), found('massage'), found('massage', 'masáž'), found('bankovanie')], [1, 1, 1, 0, 1, 0])

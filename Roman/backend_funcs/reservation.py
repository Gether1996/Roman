from django.conf import settings
from django.http import JsonResponse
from viewer.models import Reservation, TurnedOffDay, AlreadyMadeReservation
import json
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from zoneinfo import ZoneInfo
from django.utils.translation import gettext_lazy as _
from django.core.mail import EmailMultiAlternatives, send_mail
from django.template.loader import render_to_string
from django.core import signing
from Roman.backend_funcs.system_config import load_config
from Roman.backend_funcs.audit import change, diff_dicts, diff_snapshots, log_change, reservation_label, reservation_snapshot, RESERVATION_FIELDS, SECTION_LABELS, config_label

from Roman.backend_funcs.content import booking_enabled, find_service, get_section, notification_email, salon_location

LOCAL_TZ = ZoneInfo('Europe/Bratislava')

# --- Booking business rules (see PROJECT_RULES.md § Booking) --------------
# 1) SHARED WORKSPACE: Roman and Evka work in the SAME room — only one client
#    can be served at a time. A reservation for EITHER therapist therefore blocks
#    the slot for both. Availability and the conflict-check are cross-worker.
#    (Working hours and turned-off days stay per-worker — each has their own
#    schedule and days off.)
# 2) 15-MINUTE BREAK between reservations: after a booking ends there must be a
#    15-min gap before the next one can start (e.g. 16:00–16:45 → next from 17:00).
# 3) A reservation blocks its slot from the moment it is created and stays blocked
#    until the therapist cancels/rejects it — pending ("awaiting approval")
#    reservations still block; only cancelled statuses release the slot.
BREAK_BETWEEN_RESERVATIONS = timedelta(minutes=15)  # default, configurable in the admin panel
DEFAULT_PUBLIC_LEAD_DAYS = 2      # customers can't book today + tomorrow (default)
DEFAULT_ADMIN_DAYS_AHEAD = 180
APPROVE_SALT = 'approve-reservation'
CANCELLED_STATUSES = ('Zrušená zákazníkom', 'Zrušená Masérom')


def slot_blocking_reservations(**filters):
    """Reservations that occupy the shared workspace: everything except cancelled
    ones (i.e. both approved AND pending-awaiting-approval).

    NOTE: intentionally NOT filtered by worker — the room is shared, so a booking
    for either therapist blocks the slot. Pass only date/time filters.
    """
    return Reservation.objects.filter(**filters).exclude(status__in=CANCELLED_STATUSES)


def _settings_int(key, default, minimum=0, maximum=10000):
    """Read an int from the [settings] section (DB) with a safe fallback."""
    parser = load_config()
    try:
        value = int(parser.get('settings', key, fallback=str(default)))
    except (TypeError, ValueError):
        return default
    return max(minimum, min(maximum, value))


def booking_break():
    """Break between reservations (admin-configurable, default 15 min)."""
    return timedelta(minutes=_settings_int('break_minutes', 15, 0, 120))


def public_lead_days():
    """How many days from today are closed for online booking (2 = today + tomorrow)."""
    return _settings_int('public_lead_days', DEFAULT_PUBLIC_LEAD_DAYS, 0, 30)


def admin_days_ahead():
    return _settings_int('admin_days_ahead', DEFAULT_ADMIN_DAYS_AHEAD, 7, 730)


def site_url():
    return getattr(settings, 'SITE_URL', 'https://masazevlcince.sk').rstrip('/')


def approve_token(reservation_id):
    return signing.dumps(int(reservation_id), salt=APPROVE_SALT)


def check_approve_token(reservation_id, token):
    try:
        return signing.loads(token or '', salt=APPROVE_SALT, max_age=60 * 60 * 24 * 90) == int(reservation_id)
    except (signing.BadSignature, TypeError, ValueError):
        return False


def build_google_calendar_link(reservation):
    """Build an 'Add to Google Calendar' URL prefilled from a reservation.

    Times are naive local time (USE_TZ=False, Europe/Bratislava); we pass them
    as floating times together with ctz so Google interprets them correctly
    regardless of the viewer's own timezone.
    """
    start = getattr(reservation, 'datetime_from', None)
    end = getattr(reservation, 'datetime_to', None)
    if not start or not end:
        return ''

    massage = (reservation.massage_name or 'Masáž').strip()
    title = f'{massage} – {reservation.worker}'

    detail_lines = [f'Masér: {reservation.worker}', f'Typ: {massage}']
    if reservation.name_surname:
        detail_lines.append(f'Meno: {reservation.name_surname}')
    if reservation.phone_number:
        detail_lines.append(f'Tel.: {reservation.phone_number}')
    detail_lines.append('Masáže Vlčince')

    params = {
        'action': 'TEMPLATE',
        'text': title,
        'dates': f"{start.strftime('%Y%m%dT%H%M%S')}/{end.strftime('%Y%m%dT%H%M%S')}",
        'details': '\n'.join(detail_lines),
        'location': salon_location(),
        'ctz': 'Europe/Bratislava',
    }
    return 'https://calendar.google.com/calendar/render?' + urlencode(params)


def _ics_escape(value):
    """Escape a text value for an iCalendar field."""
    return (str(value or '')
            .replace('\\', '\\\\')
            .replace(';', '\\;')
            .replace(',', '\\,')
            .replace('\n', '\\n'))


def build_ics(reservation):
    """Build an iCalendar (.ics) event for a reservation.

    Works with Apple Calendar, Outlook and Google — anything that understands
    .ics. Naive local times (Europe/Bratislava) are converted to UTC so the
    event lands at the right moment regardless of the recipient's timezone.
    """
    start = getattr(reservation, 'datetime_from', None)
    end = getattr(reservation, 'datetime_to', None)
    if not start or not end:
        return ''

    def to_utc(dt):
        return dt.replace(tzinfo=LOCAL_TZ).astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')

    massage = (reservation.massage_name or 'Masáž').strip()
    summary = f'{massage} – {reservation.worker}'

    desc_lines = [f'Masér: {reservation.worker}', f'Typ: {massage}']
    if reservation.name_surname:
        desc_lines.append(f'Meno: {reservation.name_surname}')
    if reservation.phone_number:
        desc_lines.append(f'Tel.: {reservation.phone_number}')
    desc_lines.append('Masáže Vlčince')

    created = getattr(reservation, 'created_at', None) or datetime.now()
    uid = f'reservation-{getattr(reservation, "id", "") or to_utc(start)}@masazevlcince.sk'

    lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Masaze Vlcince//Rezervacia//SK',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        f'UID:{uid}',
        f'DTSTAMP:{to_utc(created)}',
        f'DTSTART:{to_utc(start)}',
        f'DTEND:{to_utc(end)}',
        f'SUMMARY:{_ics_escape(summary)}',
        f'DESCRIPTION:{_ics_escape(chr(10).join(desc_lines))}',
        f'LOCATION:{_ics_escape(salon_location())}',
        'END:VEVENT',
        'END:VCALENDAR',
    ]
    return '\r\n'.join(lines) + '\r\n'


def send_email(subject, html_message, to_mail, ics_content=None, ics_filename='rezervacia.ics'):
    """Send an HTML e-mail, optionally attaching a calendar (.ics) invite so the
    recipient can add the appointment to Apple Calendar / Outlook / Google."""
    from_email = getattr(settings, 'EMAIL_HOST_USER')
    if ics_content:
        message = EmailMultiAlternatives(subject=subject, body='', from_email=from_email, to=[to_mail])
        message.attach_alternative(html_message, 'text/html')
        message.attach(ics_filename, ics_content, 'text/calendar; charset=utf-8; method=PUBLISH')
        message.send()
    else:
        send_mail(
            subject=subject,
            message='',
            from_email=from_email,
            recipient_list=[to_mail],
            html_message=html_message,
        )

def prepare_reservation_data(reservation):
    data = {
        'id': str(reservation.id),
        'name_surname': reservation.name_surname,
        'massage_name': reservation.massage_name if reservation.massage_name else "",
        'email': reservation.email if reservation.email else '',
        'phone_number': str(reservation.phone_number).replace(" ", "") if reservation.phone_number else '',
        'date': reservation.get_date_string(),
        'slot': reservation.get_time_range_string(),
        'active': reservation.active,
        'worker': reservation.worker,
        'status': reservation.status,
        'created_at': reservation.get_created_at_string(),
        'special_request': reservation.special_request if reservation.special_request else '',
        'personal_note': reservation.personal_note if reservation.personal_note else '',
        'cancellation_reason': reservation.cancellation_reason if reservation.cancellation_reason else '',
    }
    return data

def create_reservation(request):
    if request.method != 'POST':
        return JsonResponse({
            'status': 'error',
            'error_code': 'METHOD_NOT_ALLOWED',
            'message_sk': 'Nesprávna metóda požiadavky',
            'message_en': 'Invalid request method'
        }, status=405)
    
    try:
        # Parse JSON data
        try:
            json_data = json.loads(request.body)
        except json.JSONDecodeError:
            return JsonResponse({
                'status': 'error',
                'error_code': 'INVALID_JSON',
                'message_sk': 'Neplatný formát dát',
                'message_en': 'Invalid data format'
            }, status=400)
        
        # Determine user type
        active = False
        status = 'Čaká sa schválenie'
        note = 'user'
        user = request.user if request.user.is_authenticated else None
        is_superuser = user and user.is_superuser
        
        if is_superuser:
            active = True
            status = 'Schválená'
            note = 'admin'
        
        # Validate required fields
        required_fields = {
            'selectedDate': ('Dátum nie je vyplnený', 'Date is required'),
            'timeSlot': ('Časový slot nie je vyplnený', 'Time slot is required'),
            'duration': ('Dĺžka rezervácie nie je vyplnená', 'Duration is required'),
            'massageName': ('Typ masáže nie je vyplnený', 'Massage type is required'),
            'nameSurname': ('Meno a priezvisko nie je vyplnené', 'Name and surname is required'),
            'worker': ('Masér nie je vyplnený', 'Worker is required'),
        }
        
        # For non-superusers, email and phone are required
        if not is_superuser:
            required_fields['email'] = ('Email nie je vyplnený', 'Email is required')
            required_fields['phone'] = ('Telefónne číslo nie je vyplnené', 'Phone number is required')
        
        # Check all required fields
        for field, (msg_sk, msg_en) in required_fields.items():
            value = json_data.get(field)
            if not value or (isinstance(value, str) and not value.strip()):
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'MISSING_FIELD',
                    'field': field,
                    'message_sk': msg_sk,
                    'message_en': msg_en
                }, status=400)
        
        # Extract and validate data
        selected_date = json_data.get('selectedDate', '').strip()
        time_slot = json_data.get('timeSlot', '').strip()
        duration = json_data.get('duration')
        massage_name = json_data.get('massageName', '').strip()
        name_surname = json_data.get('nameSurname', '').strip()
        email = json_data.get('email', '').strip()
        phone = json_data.get('phone', '').strip()
        worker = json_data.get('worker', '').strip()
        note_text = json_data.get('note', '').strip()
        
        # Validate email format for non-superusers
        if not is_superuser and email:
            import re
            email_pattern = r'^[^\s@]+@[^\s@]+\.[^\s@]+$'
            if not re.match(email_pattern, email):
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'INVALID_EMAIL',
                    'message_sk': 'Neplatný formát emailu',
                    'message_en': 'Invalid email format'
                }, status=400)
        
        # Validate date format
        try:
            date_obj = datetime.strptime(selected_date, '%Y-%m-%d').date()
        except ValueError:
            return JsonResponse({
                'status': 'error',
                'error_code': 'INVALID_DATE',
                'message_sk': 'Neplatný formát dátumu',
                'message_en': 'Invalid date format'
            }, status=400)
        
        # Validate time format
        try:
            time_obj = datetime.strptime(time_slot, '%H:%M').time()
        except ValueError:
            return JsonResponse({
                'status': 'error',
                'error_code': 'INVALID_TIME',
                'message_sk': 'Neplatný formát času',
                'message_en': 'Invalid time format'
            }, status=400)
        
        # Validate duration
        try:
            duration_int = int(duration)
            if duration_int not in [30, 45, 60, 90, 120]:
                raise ValueError
        except (ValueError, TypeError):
            return JsonResponse({
                'status': 'error',
                'error_code': 'INVALID_DURATION',
                'message_sk': 'Neplatná dĺžka rezervácie',
                'message_en': 'Invalid reservation duration'
            }, status=400)
        
        # Validate text fields length (must match model field max_length)
        max_lengths = {
            'name_surname': (150, 'Meno a priezvisko je príliš dlhé (max 150 znakov)', 'Name and surname is too long (max 150 characters)'),
            'email': (254, 'Email je príliš dlhý (max 254 znakov)', 'Email is too long (max 254 characters)'),
            'phone': (20, 'Telefónne číslo je príliš dlhé (max 20 znakov)', 'Phone number is too long (max 20 characters)'),
            'massage_name': (250, 'Názov masáže je príliš dlhý (max 250 znakov)', 'Massage name is too long (max 250 characters)'),
            'worker': (100, 'Meno maséra je príliš dlhé (max 100 znakov)', 'Worker name is too long (max 100 characters)'),
            'note_text': (200, 'Poznámka je príliš dlhá (max 200 znakov)', 'Note is too long (max 200 characters)'),
        }
        
        for field_name, (max_len, msg_sk, msg_en) in max_lengths.items():
            value = locals()[field_name]
            if value and len(value) > max_len:
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'FIELD_TOO_LONG',
                    'field': field_name,
                    'message_sk': msg_sk,
                    'message_en': msg_en
                }, status=400)
        
        # Validate worker value
        valid_workers = ['Roman', 'Evka']
        if worker not in valid_workers:
            return JsonResponse({
                'status': 'error',
                'error_code': 'INVALID_WORKER',
                'message_sk': f'Neplatný masér. Povolené hodnoty: {", ".join(valid_workers)}',
                'message_en': f'Invalid worker. Allowed values: {", ".join(valid_workers)}'
            }, status=400)
        
        # Check if date is not in the past
        today = datetime.now().date()
        if date_obj < today:
            return JsonResponse({
                'status': 'error',
                'error_code': 'DATE_IN_PAST',
                'message_sk': 'Nemôžete vytvoriť rezerváciu v minulosti',
                'message_en': 'Cannot create reservation in the past'
            }, status=400)
        
        if not is_superuser:
            if (date_obj - today).days < public_lead_days():
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'TOO_SOON',
                    'message_sk': 'Na tento deň už nie je možné rezervovať online. Zavolajte nám prosím.',
                    'message_en': 'Online booking for this day is closed. Please call us.'
                }, status=400)
            if not booking_enabled(worker):
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'WORKER_UNAVAILABLE',
                    'message_sk': 'U tohto terapeuta momentálne nie je možné rezervovať online.',
                    'message_en': 'Online booking is currently not available for this therapist.'
                }, status=400)
            if not find_service(worker, massage_name, duration_int):
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'INVALID_SERVICE',
                    'message_sk': 'Vybraná služba už nie je dostupná. Obnovte prosím stránku.',
                    'message_en': 'The selected service is no longer available. Please refresh the page.'
                }, status=400)
            if get_section('booking').get('require_consent') and not json_data.get('consent'):
                return JsonResponse({
                    'status': 'error',
                    'error_code': 'CONSENT_REQUIRED',
                    'message_sk': 'Pre dokončenie rezervácie je potrebný súhlas s obchodnými podmienkami.',
                    'message_en': 'Please agree to the terms and conditions to complete the reservation.'
                }, status=400)

        # Create datetime objects
        datetime_from_obj = datetime.combine(date_obj, time_obj)
        date_time_to_obj = datetime_from_obj + timedelta(minutes=duration_int)
        
        # Check for conflicting reservations. The workspace is shared by both
        # therapists (one client at a time), so a booking for EITHER blocks the
        # slot — and there must be a 15-min break between reservations. A slot is
        # taken as soon as it is booked (pending or approved) and only frees up
        # once cancelled, so nobody can grab the same time before it is approved.
        brk = booking_break()
        conflicting_reservations = slot_blocking_reservations(
            datetime_from__date=date_obj,
        ).exclude(
            datetime_to__lte=datetime_from_obj - brk
        ).exclude(
            datetime_from__gte=date_time_to_obj + brk
        )
        
        if conflicting_reservations.exists():
            return JsonResponse({
                'status': 'error',
                'error_code': 'TIME_SLOT_TAKEN',
                'message_sk': 'Tento čas je už obsadený. Vyberte si prosím iný.',
                'message_en': 'This time has already been taken. Please choose another one.'
            }, status=409)
        
        # Load config (own copy – a shared one would be emptied by a parallel request)
        config = load_config()

        # Server-side availability guard for public bookings. The admin keeps full
        # freedom (manual/override bookings), but a stale or tampered client must
        # not be able to book a turned-off day or a time outside working hours.
        if not is_superuser:
            # 1) Turned-off day (whole day or an overlapping partial window)
            turned_off_days = TurnedOffDay.objects.filter(worker=worker, date=date_obj)
            for off in turned_off_days:
                if off.whole_day:
                    return JsonResponse({
                        'status': 'error',
                        'error_code': 'TIME_SLOT_TAKEN',
                        'message_sk': 'Tento termín už nie je dostupný. Prosím, vyberte iný.',
                        'message_en': 'This time is no longer available. Please choose another.'
                    }, status=409)
                if off.time_from and off.time_to:
                    off_start = datetime.combine(date_obj, off.time_from)
                    off_end = datetime.combine(date_obj, off.time_to)
                    if datetime_from_obj < off_end and off_start < date_time_to_obj:
                        return JsonResponse({
                            'status': 'error',
                            'error_code': 'TIME_SLOT_TAKEN',
                            'message_sk': 'Tento termín už nie je dostupný. Prosím, vyberte iný.',
                            'message_en': 'This time is no longer available. Please choose another.'
                        }, status=409)

            # 2) Within configured working hours for that weekday
            section = 'settings-roman' if worker == 'Roman' else 'settings-evka'
            if section in config:
                weekday_name = date_obj.strftime('%A')
                start_str = config[section].get(f'{weekday_name}_starting_hour')
                end_str = config[section].get(f'{weekday_name}_ending_hour')
                if weekday_name not in config[section].get('working_days', '') or not start_str or not end_str:
                    return JsonResponse({
                        'status': 'error',
                        'error_code': 'OUTSIDE_HOURS',
                        'message_sk': 'Vybraný čas je mimo otváracích hodín.',
                        'message_en': 'The selected time is outside working hours.'
                    }, status=400)
                try:
                    day_start = datetime.combine(date_obj, datetime.strptime(start_str, '%H:%M').time())
                    day_end = datetime.combine(date_obj, datetime.strptime(end_str, '%H:%M').time())
                    if datetime_from_obj < day_start or date_time_to_obj > day_end:
                        return JsonResponse({
                            'status': 'error',
                            'error_code': 'OUTSIDE_HOURS',
                            'message_sk': 'Vybraný čas je mimo otváracích hodín.',
                            'message_en': 'The selected time is outside working hours.'
                        }, status=400)
                except ValueError:
                    pass

        # Create reservation
        new_reservation = Reservation.objects.create(
            massage_name=massage_name,
            user=user,
            name_surname=name_surname,
            email=email if email else None,
            phone_number=phone if phone else None,
            worker=worker,
            status=status,
            active=active,
            special_request=note_text if note == 'user' else '',
            personal_note=note_text if note == 'admin' else '',
            datetime_from=datetime_from_obj,
            datetime_to=date_time_to_obj,
            created_at=datetime.now(),
            updated_at=datetime.now(),
            consent_at=datetime.now() if json_data.get('consent') else None,
        )
        
        log_change(request, 'create', 'reservation',
                   (f'Nová rezervácia (vytvoril admin): ' if is_superuser else 'Nová rezervácia od klienta: ') + reservation_label(new_reservation),
                   obj=new_reservation, actor_name=name_surname,
                   changes=[change(k, RESERVATION_FIELDS[k], '', v) for k, v in reservation_snapshot(new_reservation).items() if v])

        # Save to AlreadyMadeReservation (using update_or_create for safety)
        try:
            already_created_reservation, created = AlreadyMadeReservation.objects.update_or_create(
                name_surname=name_surname,
                defaults={
                    'email': email if email else None,
                    'phone_number': phone if phone else None,
                }
            )
        except Exception as e:
            # Log but don't fail the reservation if AlreadyMadeReservation fails
            import logging
            logging.getLogger(__name__).error('AlreadyMadeReservation update failed: %s', e)
        
        # Send email notifications
        try:
            if note == 'user':
                subject = f'Nová rezervácia ({new_reservation.worker})'
                accept_link = f'{site_url()}/approve_reservation_mail/{new_reservation.id}/?t={approve_token(new_reservation.id)}'
                all_reservations_link = f'{site_url()}/all_reservations/'
                text = f'Nová rezervácia pre maséra {new_reservation.worker}'
                html_message = render_to_string('email_template.html',
                                                {'reservation': prepare_reservation_data(new_reservation),
                                                 'button': True,
                                                 'accept_link': accept_link,
                                                 'all_reservations_link': all_reservations_link,
                                                 'calendar_link': build_google_calendar_link(new_reservation),
                                                 'text': text,
                                                 })
                send_email(subject, html_message, notification_email(), ics_content=build_ics(new_reservation))

            if note == 'admin' and new_reservation.email:
                subject = f'Rezervácia potvrdená / Reservation accepted'
                html_message = render_to_string('email_template.html',
                                                {'reservation': prepare_reservation_data(new_reservation),
                                                 'button': None,
                                                 'accept_link': None,
                                                 'all_reservations_link': None,
                                                 'calendar_link': build_google_calendar_link(new_reservation),
                                                 'text': 'Rezervácia potvrdená / Reservation accepted',
                                                 })
                send_email(subject, html_message, new_reservation.email, ics_content=build_ics(new_reservation))
        except Exception as email_error:
            # Log email error but don't fail the reservation
            import logging
            logging.getLogger(__name__).error('Email sending failed: %s', email_error)
        
        return JsonResponse({
            'status': 'success',
            'reservation_id': str(new_reservation.id),
            'message_sk': 'Rezervácia bola úspešne vytvorená',
            'message_en': 'Reservation created successfully'
        })
        
    except Exception as e:
        # Log the error for debugging
        import traceback
        import logging
        logging.getLogger(__name__).error('Error creating reservation: %s\n%s', e, traceback.format_exc())
        
        return JsonResponse({
            'status': 'error',
            'error_code': 'SERVER_ERROR',
            'message_sk': 'Vyskytla sa chyba pri vytváraní rezervácie. Skúste to prosím znova alebo nás kontaktujte.',
            'message_en': 'An error occurred while creating the reservation. Please try again or contact us.'
        }, status=500)

def check_available_slots(request):
    if request.method == 'POST':
        config = load_config()
        try:
            json_data = json.loads(request.body)
        except (json.JSONDecodeError, ValueError):
            return JsonResponse({'status': 'error', 'message': 'Invalid JSON.'}, status=400)

        worker = json_data.get('worker')
        if worker not in ('Roman', 'Evka'):
            return JsonResponse({'status': 'error', 'message': 'Invalid worker.'}, status=400)

        selected_date_str = json_data.get('selectedDate', '')
        try:
            selected_date = datetime.strptime(selected_date_str, '%Y-%m-%d').date()
        except (ValueError, TypeError):
            return JsonResponse({'status': 'error', 'message': 'Invalid date format. Expected YYYY-MM-DD.'}, status=400)

        weekday_name = selected_date.strftime('%A')

        section = 'settings-roman' if worker == 'Roman' else 'settings-evka'
        if section not in config:
            return JsonResponse({'status': 'error', 'message': 'Server configuration missing.'}, status=503)
        worker_config = config[section]

        # If the day is not a working day (or the hours aren't configured), there
        # are simply no slots — return an empty list instead of crashing.
        working_days = worker_config.get('working_days', '')
        starting_hour_str = worker_config.get(f'{weekday_name}_starting_hour')
        ending_hour_str = worker_config.get(f'{weekday_name}_ending_hour')
        if weekday_name not in working_days or not starting_hour_str or not ending_hour_str:
            return JsonResponse({'status': 'success', 'available_slots': []})

        # Determine work hours
        try:
            starting_hour = datetime.strptime(starting_hour_str, '%H:%M').time()
            ending_hour = datetime.strptime(ending_hour_str, '%H:%M').time()
        except ValueError:
            return JsonResponse({'status': 'success', 'available_slots': []})

        # Reservations block the SHARED workspace across both therapists (only one
        # client at a time). Turned-off days stay per-worker (own days off).
        reservations = slot_blocking_reservations(datetime_from__date=selected_date)
        turned_off_days = TurnedOffDay.objects.filter(worker=worker, date=selected_date)
        brk = booking_break()

        if not request.user.is_superuser:
            if not booking_enabled(worker) or (selected_date - datetime.now().date()).days < public_lead_days():
                return JsonResponse({'status': 'success', 'available_slots': []})

        # Don't offer start times in the past when booking for the current day.
        now = datetime.now()
        min_start = now if selected_date == now.date() else None

        # Create a list of all possible slots for the day
        available_slots = []
        current_time = datetime.combine(selected_date, starting_hour)
        end_time = datetime.combine(selected_date, ending_hour)

        # Calculate the end time for the last possible starting slot to account for the minimum reservation time
        last_possible_start = end_time - timedelta(minutes=30)  # Adjust for 30-minute reservations

        while current_time <= last_possible_start:  # Include last possible starting time
            if min_start and current_time < min_start:
                current_time += timedelta(minutes=15)
                continue
            next_time = current_time + timedelta(minutes=15)  # Assuming 15-minute slots
            slot_start = current_time.time()
            slot_end = next_time.time()

            # Check if the slot overlaps with any turned-off time or reservations
            is_available = True

            # Check against turned-off days with specific times
            for turned_off_day in turned_off_days:
                turned_off_start = turned_off_day.time_from
                turned_off_end = turned_off_day.time_to

                # If the turned-off day covers the whole day, mark as unavailable
                if turned_off_day.whole_day:
                    is_available = False
                    break

                # If the turned-off period is specified, exclude overlapping slots
                if turned_off_start and turned_off_end:
                    # Calculate slot end time considering the 30-minute duration
                    slot_end = (datetime.combine(selected_date, slot_start) + timedelta(minutes=30)).time()

                    # Check if any part of the slot overlaps with the turned-off period
                    if not (slot_end <= turned_off_start or slot_start >= turned_off_end):
                        is_available = False
                        break

            # Check against reservations (with the 15-min break before & after)
            for reservation in reservations:
                reservation_start_time = (reservation.datetime_from - brk).time()
                reservation_end_time = (reservation.datetime_to + brk).time()

                # Check if the entire 30-minute duration is available
                if (slot_start < reservation_end_time and
                        (datetime.combine(selected_date, slot_start) + timedelta(
                            minutes=30)).time() > reservation_start_time):
                    is_available = False
                    break

            if is_available:
                available_slots.append(f"{slot_start.strftime('%H:%M')}")

            current_time = next_time
        return JsonResponse({'status': 'success', 'available_slots': available_slots})
    return JsonResponse({'status': 'error'})

def check_available_slots_ahead(request, worker):
    if request.method == 'GET':
        if worker not in ('Roman', 'Evka'):
            return JsonResponse({'status': 'error', 'message': 'Invalid worker.'}, status=400)

        config = load_config()

        if 'settings-roman' not in config or 'settings-evka' not in config:
            return JsonResponse({'status': 'error', 'message': 'Server configuration missing.'}, status=503)

        now = datetime.now()
        today = now.date()
        tomorrow = today + timedelta(days=1)
        worker_config = config['settings-roman'] if worker == 'Roman' else config['settings-evka']
        admin_logged_in = request.user.is_superuser

        if admin_logged_in:
            days_to_check_ahead = admin_days_ahead()
        else:
            if not booking_enabled(worker):
                return JsonResponse({'status': 'success', 'events': []})
            days_to_check_ahead = int(worker_config['days_ahead'])
        lead_days = public_lead_days()
        working_days = worker_config['working_days']
        end_date = today + timedelta(days=days_to_check_ahead)

        def intervals_overlap(start1, end1, start2, end2):
            # true if any overlap at all (half-open intervals [start, end))
            return start1 < end2 and start2 < end1

        slot_duration = timedelta(minutes=30)
        # Count non-overlapping 30-min slots so the number shown on the calendar
        # reflects how many real appointments fit (a massage is min. 30 min).
        # Previously this stepped every 15 min, counting overlapping windows and
        # massively overstating availability (e.g. "45 voľných" for a single day).
        start_step = timedelta(minutes=30)
        buffer = booking_break()  # break between reservations (default 15 min)
        events = []

        for single_date in (today + timedelta(n) for n in range((end_date - today).days + 1)):
            if not admin_logged_in and (single_date - today).days < lead_days:
                continue
            weekday_name = single_date.strftime('%A')

            if weekday_name not in working_days:
                continue

            starting_hour_str = worker_config.get(f'{weekday_name}_starting_hour')
            ending_hour_str = worker_config.get(f'{weekday_name}_ending_hour')
            if not starting_hour_str or not ending_hour_str:
                continue

            starting_hour = datetime.strptime(starting_hour_str, '%H:%M').time()
            ending_hour = datetime.strptime(ending_hour_str, '%H:%M').time()
            day_start = datetime.combine(single_date, starting_hour)
            day_end = datetime.combine(single_date, ending_hour)

            # 1) Entire day turned off?
            turned_off_day = TurnedOffDay.objects.filter(
                worker=worker, date=single_date, whole_day=True
            ).first()
            if turned_off_day:
                continue

            # 2) Build blocked intervals (as datetimes)
            blocked = []

            # Reservations block the SHARED workspace across both therapists
            # — apply the ±15 min break and clip to the work window
            reservations = slot_blocking_reservations(
                datetime_from__date=single_date
            )
            for r in reservations:
                b_start = max(day_start, r.datetime_from - buffer)  # (NEW)
                b_end   = min(day_end,   r.datetime_to   + buffer)  # (NEW)
                if b_start < b_end:                                  # (NEW)
                    blocked.append((b_start, b_end))                 # (NEW)

            # Partial turned-off slots (unchanged)
            turned_off_slots = TurnedOffDay.objects.filter(
                worker=worker, date=single_date, whole_day=False
            )
            for off in turned_off_slots:
                off_start = datetime.combine(single_date, off.time_from)
                off_end = datetime.combine(single_date, off.time_to)
                blocked.append((off_start, off_end))

            # Merge (unchanged)
            blocked.sort(key=lambda x: x[0])
            merged = []
            for b_start, b_end in blocked:
                if not merged or b_start > merged[-1][1]:
                    merged.append([b_start, b_end])
                else:
                    merged[-1][1] = max(merged[-1][1], b_end)
            blocked = [(s, e) for s, e in merged]

            # 3) Count non-overlapping full 30-min slots (step == slot duration)
            available_slots_count = 0
            t = day_start
            last_possible_start = day_end - slot_duration
            while t <= last_possible_start:
                slot_start = t
                slot_end = t + slot_duration

                # Skip slots already in the past when the day is today (admin can
                # see today) so the count matches the per-day booking slot list.
                if single_date == today and slot_start < now:
                    t += start_step
                    continue

                overlaps = any(
                    intervals_overlap(slot_start, slot_end, b_start, b_end)
                    for (b_start, b_end) in blocked
                )
                if not overlaps:
                    available_slots_count += 1
                    # jump past this slot so slots never overlap each other
                    t = slot_end
                    continue

                t += start_step

            # 4) Format event title for modern display
            if available_slots_count == 1:
                possible = _('voľný')
                possible_en = 'available'
            elif 2 <= available_slots_count <= 4:
                possible = _('voľné')
                possible_en = 'available'
            else:
                possible = _('voľných')
                possible_en = 'available'

            if available_slots_count > 0:
                # Create bilingual title with emoji/icon
                title_sk = f"✓ {available_slots_count} {possible}"
                title_en = f"✓ {available_slots_count} {possible_en}"
                
                events.append({
                    'start': single_date.strftime('%Y-%m-%d'),
                    'end': single_date.strftime('%Y-%m-%d'),
                    'title': title_sk,  # Backend sends SK, JS can handle language switching if needed
                    'className': 'allowed-events-day',
                    'extendedProps': {
                        'available_count': available_slots_count,
                        'title_en': title_en,
                        'title_sk': title_sk
                    }
                })

        return JsonResponse({'status': 'success', 'events': events})
    return JsonResponse({'status': 'error'})

def check_available_durations(request, worker):
    if request.method == 'POST':
        if worker not in ('Roman', 'Evka'):
            return JsonResponse({'status': 'error', 'message': 'Invalid worker.'}, status=400)

        config = load_config()
        try:
            json_data = json.loads(request.body)
        except (json.JSONDecodeError, ValueError):
            return JsonResponse({'status': 'error', 'message': 'Invalid JSON.'}, status=400)

        selected_date_str = json_data.get('pickedDateGeneralData', '')
        time_slot_start_str = json_data.get('timeSlot', '')
        try:
            selected_date = datetime.strptime(selected_date_str, '%Y-%m-%d').date()
        except (ValueError, TypeError):
            return JsonResponse({'status': 'error', 'message': 'Invalid date format. Expected YYYY-MM-DD.'}, status=400)
        try:
            time_slot_start = datetime.strptime(time_slot_start_str, '%H:%M').time()
        except (ValueError, TypeError):
            return JsonResponse({'status': 'error', 'message': 'Invalid time format. Expected HH:MM.'}, status=400)
        weekday_name = selected_date.strftime('%A')

        section = 'settings-roman' if worker == 'Roman' else 'settings-evka'
        if section not in config:
            return JsonResponse({'status': 'error', 'message': 'Server configuration missing.'}, status=503)
        worker_config = config[section]
        starting_hour_str = worker_config.get(f'{weekday_name}_starting_hour')
        ending_hour_str = worker_config.get(f'{weekday_name}_ending_hour')
        if not starting_hour_str or not ending_hour_str:
            return JsonResponse({'status': 'success', 'available_durations': []})

        # Determine work hours
        try:
            starting_hour = datetime.strptime(starting_hour_str, '%H:%M').time()
            ending_hour = datetime.strptime(ending_hour_str, '%H:%M').time()
        except ValueError:
            return JsonResponse({'status': 'success', 'available_durations': []})

        turned_off_times = TurnedOffDay.objects.filter(worker=worker, date=selected_date)
        brk = booking_break()
        # Shared workspace — a reservation for either therapist blocks the slot.
        reservations = slot_blocking_reservations(datetime_from__date=selected_date)

        # Define possible duration windows in minutes
        duration_options = [30, 45, 60, 90, 120]
        available_durations = []

        for duration in duration_options:
            end_time = (datetime.combine(selected_date, time_slot_start) + timedelta(minutes=duration)).time()

            # Check if the window is within working hours
            if not (starting_hour <= time_slot_start <= ending_hour and starting_hour <= end_time <= ending_hour):
                continue

            # Check if this duration overlaps with any turned-off times
            overlaps = False
            for off_day in turned_off_times:
                off_start = off_day.time_from
                off_end = off_day.time_to

                if off_day.whole_day or (off_start and off_end and off_start < end_time and time_slot_start < off_end):
                    overlaps = True
                    break

            # Check for overlap with existing reservations, with the 15-min break
            for reservation in reservations:
                reservation_start = (reservation.datetime_from - brk).time()
                reservation_end = (reservation.datetime_to + brk).time()

                if reservation_start < end_time and time_slot_start < reservation_end:
                    overlaps = True
                    break

            if not overlaps:
                available_durations.append(duration)

        return JsonResponse({'status': 'success', 'available_durations': available_durations})
    return JsonResponse({'status': 'error'})

def cancellation_message(value):
    """Text for the other side of a cancellation -> (text, error response). Too long is refused, never cut."""
    text = str(value or '').strip()
    limit = Reservation._meta.get_field('cancellation_reason').max_length
    if len(text) > limit:
        return None, JsonResponse({'status': 'error', 'error_code': 'MESSAGE_TOO_LONG', 'message_sk': f'Správa je príliš dlhá, najviac {limit} znakov.', 'message_en': f'The message is too long, {limit} characters at most.'}, status=400)
    return text, None

def deactivate_reservation(request):
    if request.method == 'DELETE':
        if not request.user.is_authenticated:
            return JsonResponse({'status': 'error', 'message_sk': 'Nie ste prihlásený.', 'message_en': 'Not authenticated.'}, status=401)
        json_data = json.loads(request.body)
        try:
            reservation = Reservation.objects.get(id=json_data.get('reservation_id'))
            if not request.user.is_superuser and reservation.email != request.user.email:
                return JsonResponse({'status': 'error', 'message_sk': 'Nemáte oprávnenie zrušiť túto rezerváciu.', 'message_en': 'You are not authorized to cancel this reservation.'}, status=403)
            if not request.user.is_superuser and reservation.status in CANCELLED_STATUSES:
                return JsonResponse({'status': 'error', 'error_code': 'ALREADY_CANCELLED', 'message_sk': 'Táto rezervácia je už zrušená.', 'message_en': 'This reservation is already cancelled.'}, status=409)
            if not request.user.is_superuser and reservation.datetime_to < datetime.now():
                return JsonResponse({'status': 'error', 'error_code': 'RESERVATION_PAST', 'message_sk': 'Rezervácia, ktorá už prebehla, sa nedá zrušiť.', 'message_en': 'A past reservation cannot be cancelled.'}, status=400)
            reason, refusal = cancellation_message(json_data.get('reason'))
            if refusal:
                return refusal
            before = reservation_snapshot(reservation)
            reservation.active = False
            reservation.status = 'Zrušená zákazníkom'
            reservation.cancellation_reason = reason
            reservation.save()
            log_change(request, 'cancel', 'reservation', 'Klient zrušil rezerváciu: ' + reservation_label(reservation), obj=reservation,
                       changes=diff_snapshots(before, reservation_snapshot(reservation), RESERVATION_FIELDS))

            try:
                subject = f'Rezervácia zrušená zákazníkom'
                html_message = render_to_string('email_template.html',
                                                {'reservation': prepare_reservation_data(reservation),
                                                    'button': None,
                                                    'accept_link': None,
                                                    'text': 'Rezervácia zrušená zákazníkom' if reason else 'Zrušené zákazníkom bez udania dôvodu.',  # the reason is in the table below
                                                    })
                send_email(subject, html_message, notification_email())
            except Exception as email_error:
                import logging
                logging.getLogger(__name__).error('Cancellation email failed: %s', email_error)
            return JsonResponse({'status': 'success', 'message': _('Rezervácia úspešne zrušená.')})
        except Reservation.DoesNotExist:
            return JsonResponse({'status': 'error', 'message': _('Rezervácia sa nenašla.')})
    return JsonResponse({'status': 'error', 'message': _('Zlý request')})

def approve_reservation(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method == 'POST':
        json_data = json.loads(request.body)
        try:
            reservation = Reservation.objects.get(id=json_data.get('id'))
            if reservation.status in CANCELLED_STATUSES:  # e.g. cancelled by the client meanwhile, the time may be taken again
                return JsonResponse({'status': 'error', 'error_code': 'ALREADY_CANCELLED', 'message_sk': 'Rezervácia bola medzitým zrušená.', 'message_en': 'The reservation has been cancelled in the meantime.'}, status=409)
            before = reservation_snapshot(reservation)
            reservation.active = True
            reservation.status = 'Schválená'
            reservation.save()
            log_change(request, 'approve', 'reservation', 'Schválená rezervácia: ' + reservation_label(reservation), obj=reservation,
                       changes=diff_snapshots(before, reservation_snapshot(reservation), RESERVATION_FIELDS))

            try:
                if reservation.email:
                    subject = f'Rezervácia potvrdená / Reservation accepted'
                    html_message = render_to_string('email_template.html',
                                                    {'reservation': prepare_reservation_data(reservation),
                                                     'button': None,
                                                     'accept_link': None,
                                                     'calendar_link': build_google_calendar_link(reservation),
                                                     'text': 'Rezervácia potvrdená / Reservation accepted',
                                                     })
                    send_email(subject, html_message, reservation.email, ics_content=build_ics(reservation))
            except Exception as email_error:
                import logging
                logging.getLogger(__name__).error('Approval email failed: %s', email_error)
            return JsonResponse({'status': 'success'})
        except Reservation.DoesNotExist:
            return JsonResponse({'status': 'error'})
    return JsonResponse({'status': 'error', 'message': _('Zlý request')})

def resend_confirmation(request):
    """Admin action: re-send the confirmation e-mail (with the Google Calendar
    button) for a reservation, e.g. to preview/test the template."""
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method != 'POST':
        return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'}, status=405)
    try:
        json_data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'status': 'error', 'message_sk': 'Neplatný formát dát.', 'message_en': 'Invalid data format.'}, status=400)

    try:
        reservation = Reservation.objects.get(id=json_data.get('id'))
    except Reservation.DoesNotExist:
        return JsonResponse({'status': 'error', 'message_sk': 'Rezervácia sa nenašla.', 'message_en': 'Reservation not found.'}, status=404)

    if (reservation.status or '').startswith('Zrušená') or not (reservation.active or reservation.status == 'Schválená'):
        return JsonResponse({'status': 'error', 'error_code': 'NOT_APPROVED', 'message_sk': 'Potvrdenie sa dá poslať len pri schválenej rezervácii.', 'message_en': 'The confirmation can only be sent for an approved reservation.'}, status=409)

    if not reservation.email:
        return JsonResponse({'status': 'error', 'message_sk': 'Táto rezervácia nemá e-mailovú adresu.', 'message_en': 'This reservation has no e-mail address.'}, status=400)

    try:
        subject = 'Rezervácia potvrdená / Reservation accepted'
        html_message = render_to_string('email_template.html',
                                        {'reservation': prepare_reservation_data(reservation),
                                         'button': None,
                                         'accept_link': None,
                                         'calendar_link': build_google_calendar_link(reservation),
                                         'text': 'Rezervácia potvrdená / Reservation accepted',
                                         })
        send_email(subject, html_message, reservation.email, ics_content=build_ics(reservation))
        log_change(request, 'email', 'reservation', f'Znovu odoslané potvrdenie na {reservation.email}: ' + reservation_label(reservation), obj=reservation)
    except Exception as email_error:
        import logging
        logging.getLogger(__name__).error('Resend confirmation email failed: %s', email_error)
        return JsonResponse({'status': 'error', 'message_sk': 'E-mail sa nepodarilo odoslať.', 'message_en': 'Failed to send the e-mail.'}, status=500)

    return JsonResponse({'status': 'success', 'message_sk': f'Potvrdenie odoslané na {reservation.email}.', 'message_en': f'Confirmation sent to {reservation.email}.'})

def deactivate_reservation_by_admin(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method == 'DELETE':
        json_data = json.loads(request.body)

        try:
            reservation = Reservation.objects.get(id=json_data.get('id'))
            if reservation.status in CANCELLED_STATUSES:  # keep who cancelled it and why
                return JsonResponse({'status': 'error', 'error_code': 'ALREADY_CANCELLED', 'message_sk': 'Táto rezervácia je už zrušená.', 'message_en': 'This reservation is already cancelled.'}, status=409)
            message, refusal = cancellation_message(json_data.get('note'))
            if refusal:
                return refusal
            before = reservation_snapshot(reservation)
            reservation.active = False
            reservation.status = 'Zrušená Masérom'
            reservation.cancellation_reason = message  # the client sees it, personal_note is only for the salon
            reservation.save()
            log_change(request, 'cancel', 'reservation', 'Zrušená rezervácia (admin): ' + reservation_label(reservation), obj=reservation,
                       changes=diff_snapshots(before, reservation_snapshot(reservation), RESERVATION_FIELDS))

            try:
                if reservation.email:
                    subject = f'Rezervácia zrušená / Reservation cancelled'
                    html_message = render_to_string('email_template.html',
                                                    {'reservation': prepare_reservation_data(reservation),
                                                     'button': None,
                                                     'accept_link': None,
                                                     'text': 'Rezervácia zrušená / Reservation cancelled',
                                                     })
                    send_email(subject, html_message, reservation.email)
            except Exception as email_error:
                import logging
                logging.getLogger(__name__).error('Admin cancellation email failed: %s', email_error)
            return JsonResponse({'status': 'success'})
        except Reservation.DoesNotExist:
            return JsonResponse({'status': 'error'})
    return JsonResponse({'status': 'error', 'message': _('Zlý request')})

def delete_reservation(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method == 'DELETE':
        json_data = json.loads(request.body)
        try:
            reservation = Reservation.objects.get(id=json_data.get('id'))
            snapshot, label, rid = reservation_snapshot(reservation), reservation_label(reservation), reservation.id
            reservation.delete()
            log_change(request, 'delete', 'reservation', 'Natrvalo vymazaná rezervácia: ' + label, object_type='Reservation', object_id=rid,
                       changes=[change(k, RESERVATION_FIELDS[k], v, '') for k, v in snapshot.items() if v])
            return JsonResponse({'status': 'success'})
        except Reservation.DoesNotExist:
            return JsonResponse({'status': 'error'})
    return JsonResponse({'status': 'error', 'message': _('Zlý request')})

def add_personal_note(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method == 'POST':
        json_data = json.loads(request.body)

        try:
            reservation = Reservation.objects.get(id=json_data.get('id'))
            old_note = reservation.personal_note or ''
            reservation.personal_note = json_data.get('note')
            reservation.save()
            log_change(request, 'update', 'reservation', 'Upravená interná poznámka: ' + reservation_label(reservation), obj=reservation,
                       changes=[change('personal_note', 'Interná poznámka', old_note, reservation.personal_note or '')])
            return JsonResponse({'status': 'success'})

        except Reservation.DoesNotExist:
            return JsonResponse({'status': 'error'})
    return JsonResponse({'status': 'error', 'message': _('Zlý request')})

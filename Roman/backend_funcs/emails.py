"""E-mails about a reservation: one call `send_reservation_email(kind, reservation)`.

A new kind of e-mail needs only its texts in KINDS and that one call; the subject, the HTML and the
text part are put together here. Everything typed by people is escaped by the templates and never
reaches a header in more than one line. The internal note (personal_note) must not be used here.
"""
import logging
import re
import unicodedata
from datetime import datetime
from urllib.parse import quote

from django.conf import settings
from django.core.mail import EmailMultiAlternatives, get_connection
from django.template.loader import render_to_string

from Roman.backend_funcs.content import get_section, notification_email, salon_location

logger = logging.getLogger(__name__)

# subject: {when} = "št 14. 1. o 10:00", {worker}, {name} (one line, at most 40 characters)
# calendar: Google Calendar link and the .ics file; approve: the signed link; cancelled: message, "choose another time"
# state: one word in the header
# lead: a sentence right under the heading
# unverified: the address was only typed into the public form, so nothing the sender wrote may be in the e-mail (it could
#             carry somebody's text to a stranger): no name, phone or note
KINDS = {
    # for the client: Slovak + one English paragraph starting with heading_en
    'received': {'to': 'client', 'unverified': True, 'subject': 'Rezervácia prijatá, čaká na potvrdenie: {when} / Received',
                 'state': 'Prijatá', 'heading': 'Rezerváciu sme prijali',
                 'lead': 'Termín ešte čaká na potvrdenie. Keď ho potvrdíme, pošleme vám ďalší e-mail.',
                 'heading_en': 'We have received your reservation. It is still awaiting confirmation; '
                               'we will send you another e-mail once it is confirmed.'},
    'confirmed': {'to': 'client', 'calendar': True, 'subject': 'Rezervácia potvrdená: {when} / Confirmed',
                  'state': 'Potvrdená', 'heading': 'Rezervácia je potvrdená', 'heading_en': 'Your reservation is confirmed.'},
    'changed': {'to': 'client', 'calendar': True, 'subject': 'Zmena rezervácie: {when} / Changed',
                'state': 'Zmenená', 'heading': 'Vaša rezervácia sa zmenila', 'heading_en': 'Your reservation has changed.'},
    'cancelled': {'to': 'client', 'cancelled': True, 'subject': 'Rezervácia zrušená: {when} / Cancelled',
                  'state': 'Zrušená', 'heading': 'Rezervácia je zrušená', 'heading_en': 'Your reservation has been cancelled.'},
    # for the salon: Slovak only
    'new': {'to': 'salon', 'calendar': True, 'approve': True, 'subject': 'Nová rezervácia ({worker}): {when}, {name}',
            'state': 'Nová', 'heading': 'Nová rezervácia čaká na schválenie'},
    'cancelled_by_client': {'to': 'salon', 'cancelled': True, 'subject': 'Zrušená rezervácia ({worker}): {when}, {name}',
                            'state': 'Zrušená', 'heading': 'Klient zrušil rezerváciu'},
}

DAYS_SK = ('pondelok', 'utorok', 'streda', 'štvrtok', 'piatok', 'sobota', 'nedeľa')
DAYS_SHORT_SK = ('po', 'ut', 'st', 'št', 'pi', 'so', 'ne')
DAYS_EN = ('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')
MONTHS_EN = ('January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October',
             'November', 'December')
MAX_NAME_IN_SUBJECT = 40
SMTP_TIMEOUT = 20  # a booking sends two e-mails, both must fit into the 60 s gunicorn gives to a request


# ---------------------------------------------------------------- small helpers
def one_line(value):
    """Line breaks and other control characters become a single space."""
    return ' '.join(''.join(c if c.isprintable() else ' ' for c in str(value or '')).split())


def http_url(value):
    value = str(value or '').strip()
    return value if value.lower().startswith(('https://', 'http://')) else ''


def phone_link(number):
    digits = re.sub(r'[^+\d]', '', str(number or ''))
    return f'tel:{digits}' if digits else ''


def email_link(address):
    return 'mailto:' + quote(address, safe='@') if address else ''


def term_parts(start, end, worker):
    """The day with its name and the times, the same in the e-mails and on the page behind the link."""
    return {
        'date': f'{DAYS_SK[start.weekday()]} {start.day}. {start.month}. {start.year}',
        'date_en': f'{DAYS_EN[start.weekday()]} {start.day} {MONTHS_EN[start.month - 1]} {start.year}',
        'time': f'{start:%H:%M} – {end:%H:%M}',
        'worker': worker,
    }


def _plain(value):
    """Lower case without accents, to compare a phone label with a therapist."""
    return ''.join(c for c in unicodedata.normalize('NFKD', str(value or '')) if not unicodedata.combining(c)).lower()


def contact_details(contact, worker=''):
    """Contact from the admin panel ready for a template. Phones of the therapist, or all when there is none.
    Without database access (the forgotten password e-mail uses it in a thread)."""
    phones = [{'label': one_line(p.get('label')), 'number': one_line(p.get('number')), 'link': phone_link(p.get('number'))}
              for p in contact.get('phones') or [] if one_line(p.get('number'))]
    own = [p for p in phones if worker and _plain(worker) in _plain(p['label'])]
    email = one_line(contact.get('email'))
    return {
        'phones': own or phones,
        'email': email,
        'email_link': email_link(email),
        'address': ', '.join(part for part in (one_line(contact.get('address')), one_line(contact.get('city'))) if part),
        'maps_url': http_url(contact.get('maps_url')),
    }


def service_names(massage_name):
    """(Slovak, English) name; the English one comes from the price list."""
    name = one_line(massage_name)
    if not name:
        return 'Masáž', 'Massage'
    for service in get_section('services'):
        if one_line(service.get('backend_name')) == name:
            return name, one_line(service['name'].get('en')) or name
    return name, name


# ------------------------------------------------------------------- the e-mail
def build_reservation_email(kind, reservation, previous=None):
    """-> {'to', 'subject', 'html', 'text', 'ics'}. `previous` = (start, end, worker) before a change."""
    # reservation.py imports this module, so it can be loaded only now
    from Roman.backend_funcs.reservation import (CANCELLED_STATUSES, approve_token, build_google_calendar_link, build_ics,
                                                 site_url)
    texts = KINDS[kind]
    start = reservation.datetime_from
    name = one_line(reservation.name_surname)
    short_name = name if len(name) <= MAX_NAME_IN_SUBJECT else name[:MAX_NAME_IN_SUBJECT - 1].rstrip() + '…'
    subject = one_line(texts['subject'].format(
        when=f'{DAYS_SHORT_SK[start.weekday()]} {start.day}. {start.month}. o {start:%H:%M}', worker=reservation.worker, name=short_name))
    service, service_en = service_names(reservation.massage_name)
    phone, email = one_line(reservation.phone_number), one_line(reservation.email)
    context = {
        **{key: texts.get(key) for key in ('state', 'heading', 'heading_en', 'lead', 'cancelled', 'unverified')},
        'subject': subject,
        'term': term_parts(start, reservation.datetime_to, reservation.worker),
        'previous': term_parts(*previous) if previous else None,
        'service': service,
        'service_en': service_en,
        'contact': contact_details(get_section('contact'), reservation.worker),
        'waiting': not texts.get('lead') and not reservation.active and reservation.status not in CANCELLED_STATUSES,
        'name': name,
        'phone': phone,
        'phone_link': phone_link(phone),
        'email': email,
        'email_link': email_link(email),
        'note': one_line(reservation.special_request),
        'message': (reservation.cancellation_reason or '').strip() if texts.get('cancelled') else '',
        'created': f'{reservation.created_at.day}. {reservation.created_at.month}. {reservation.created_at:%Y o %H:%M}',
        'calendar_url': build_google_calendar_link(reservation) if texts.get('calendar') else '',
        'approve_url': f'{site_url()}/approve_reservation_mail/{reservation.id}/?t={approve_token(reservation.id)}' if texts.get('approve') else '',
        'booking_url': f'{site_url()}/reservation/',
        'all_reservations_url': f'{site_url()}/all_reservations/',
    }
    template = 'email_client' if texts['to'] == 'client' else 'email_salon'
    return {
        'to': reservation.email if texts['to'] == 'client' else notification_email(),
        'subject': subject,
        'html': render_to_string(f'{template}.html', context),
        'text': re.sub(r'\n{3,}', '\n\n', render_to_string(f'{template}.txt', context)).strip() + '\n',
        'ics': build_ics(reservation) if texts.get('calendar') else '',
    }


def send_reservation_email(kind, reservation, previous=None):
    """Send it and tell whether it went out. A failure is only logged: the reservation is already saved."""
    try:
        if KINDS[kind]['to'] == 'client' and not reservation.email:
            return False
        built = build_reservation_email(kind, reservation, previous)
        message = EmailMultiAlternatives(subject=built['subject'], body=built['text'], from_email=settings.EMAIL_HOST_USER, to=[built['to']],
                                         connection=get_connection(timeout=SMTP_TIMEOUT))
        message.attach_alternative(built['html'], 'text/html')
        if built['ics']:
            message.attach('rezervacia.ics', built['ics'], 'text/calendar; charset=utf-8; method=PUBLISH')
        message.send()
        return True
    except Exception as exc:
        # Only the kind of the error: its text could repeat the message or the signed link.
        logger.error('Reservation e-mail "%s" for reservation %s failed: %s %s', kind, reservation.pk, type(exc).__name__,
                     getattr(exc, 'smtp_code', ''))
        return False


def email_client(kind, reservation, **details):
    """The same for the one who has to know how it ended: 'sent', 'failed', 'none' when there is no address,
    or 'past': the salon only corrects the state of what is over, the client gets nothing about it."""
    if reservation.datetime_to < datetime.now():
        return 'past'
    if not reservation.email:
        return 'none'
    return 'sent' if send_reservation_email(kind, reservation, **details) else 'failed'

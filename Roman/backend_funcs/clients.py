"""Clients the admin picks from when creating a reservation (static/vue/components/ClientPicker.js)."""
import re
import unicodedata
from datetime import datetime

from Roman.backend_funcs.reservation import CANCELLED_STATUSES
from viewer.models import AlreadyMadeReservation, Reservation


def _name_key(name):
    plain = ''.join(c for c in unicodedata.normalize('NFD', name or '') if not unicodedata.combining(c))
    return ' '.join(plain.casefold().split())


def _phone_key(phone):
    """'+421 900 123 456', '00421900123456' and '0900 123 456' are the same number."""
    digits = re.sub(r'\D', '', phone or '')
    if digits.startswith('00421'):
        return digits[5:]
    if digits.startswith('421') and len(digits) >= 12:
        return digits[3:]
    return digits.lstrip('0')


def _covers(contact, other):
    """Everything known about `other` is the same in `contact`."""
    return all(not theirs or mine == theirs for mine, theirs in zip(contact, other))


def _visit(row):
    start, end = row['datetime_from'], row['datetime_to']
    return {
        'date': start.strftime('%Y-%m-%d'),
        'time': start.strftime('%H:%M'),
        'service': row['massage_name'] or '',
        'duration': int((end - start).total_seconds() // 60),
        'worker': row['worker'],
    }


def client_options():
    """Saved clients with the last and the next visit, the closest visit to today first.

    Names are not unique in real life: a reservation under a saved name with another e-mail or phone
    is offered as a separate person. Names removed from the saved clients are not offered at all.
    Two queries, however many clients there are.
    """
    people = {}
    for saved in AlreadyMadeReservation.objects.order_by('name_surname'):
        people.setdefault(_name_key(saved.name_surname), []).append({
            'id': str(saved.id), 'name_surname': saved.name_surname, 'email': saved.email or '', 'phone': saved.phone_number or '',
            'contact': ((saved.email or '').casefold(), _phone_key(saved.phone_number)), 'last': None, 'next': None,
        })

    now = datetime.now()
    keys = {}
    rows = Reservation.objects.order_by('-datetime_from').values(
        'id', 'name_surname', 'email', 'phone_number', 'datetime_from', 'datetime_to', 'worker', 'massage_name', 'status')
    for row in rows.iterator():
        name = row['name_surname']
        if name not in keys:
            keys[name] = _name_key(name)
        entries = people.get(keys[name])
        if not entries:
            continue
        contact = ((row['email'] or '').casefold(), _phone_key(row['phone_number']))
        entry = next((e for e in entries if _covers(e['contact'], contact)), None)
        if not entry:
            # The same phone (or e-mail) and something more is the same person, now with the whole contact
            entry = next((e for e in entries if any(e['contact']) and _covers(contact, e['contact'])), None)
            if not entry:
                entry = {'id': f'r{row["id"]}', 'name_surname': name, 'last': None, 'next': None}
                entries.append(entry)
            entry.update(email=row['email'] or '', phone=row['phone_number'] or '', contact=contact)
        if row['status'] in CANCELLED_STATUSES:
            continue
        # The newest come first: the last one still ahead is the next visit, the first one behind is the last visit
        if row['datetime_from'] > now:
            entry['next'] = row
        elif not entry['last']:
            entry['last'] = row

    options = [entry for entries in people.values() for entry in entries]

    def distance(entry):
        return min((abs(row['datetime_from'] - now).total_seconds() for row in (entry['last'], entry['next']) if row), default=float('inf'))

    options.sort(key=lambda entry: (distance(entry), _name_key(entry['name_surname'])))
    return [{
        'id': entry['id'], 'name_surname': entry['name_surname'], 'email': entry['email'], 'phone': entry['phone'],
        'last': _visit(entry['last']) if entry['last'] else None,
        'next': _visit(entry['next']) if entry['next'] else None,
    } for entry in options]

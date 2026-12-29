"""Clients of the salon: the ones the admin picks from (static/vue/components/ClientPicker.js), their saved contact and what is known about them.

Everything here is only for the superuser. The notes may be about health: never put them in an address, a log or an e-mail.
"""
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


def _contact(email, phone):
    return (email or '').strip().casefold(), _phone_key(phone)


def _shares(contact, other):
    """The same phone or the same e-mail."""
    return any(mine and mine == theirs for mine, theirs in zip(contact, other))


def remember_client(name, email, phone, add=True):
    """Save the contact from a reservation the admin has made or corrected.

    A saved contact changes only for the same person (the phone or the e-mail is the same, or nothing was known yet) and an empty
    value never erases a known one. Somebody else of the same name is offered from the reservation, see client_options().
    """
    email, phone = email or None, phone or None
    if add:
        person, created = AlreadyMadeReservation.objects.get_or_create(name_surname=name, defaults={'email': email, 'phone_number': phone})
        if created:
            return
    else:
        person = AlreadyMadeReservation.objects.filter(name_surname=name).first()
        if not person:
            return
    saved = _contact(person.email, person.phone_number)
    if any(saved) and not _shares(saved, _contact(email, phone)):
        return
    new = (email or person.email, phone or person.phone_number)
    if new != (person.email, person.phone_number):
        person.email, person.phone_number = new
        person.save()


# ------------------------------------------------------- what is known about the client of a reservation
NO_SHOW = 'Neprišiel'  # the first word of the internal note, the text the admin wrote stays behind it
NO_SHOW_MARK = f'{NO_SHOW} · '


def split_no_show(note):
    """-> (did not come, the note without that word)"""
    note = note or ''
    if note == NO_SHOW:
        return True, ''
    return (True, note[len(NO_SHOW_MARK):]) if note.startswith(NO_SHOW_MARK) else (False, note)


def reservations_of_client(reservation):
    """Other reservations of the same person, the newest first: the same e-mail or phone (however it is written).
    Without any contact the same name, again only without a contact: two people of one name must not be mixed."""
    contact, name = _contact(reservation.email, reservation.phone_number), _name_key(reservation.name_surname)

    def same(row):
        other = _contact(row[2], row[3])
        return _shares(contact, other) if any(contact) else not any(other) and _name_key(row[1]) == name

    rows = Reservation.objects.exclude(id=reservation.id).values_list('id', 'name_surname', 'email', 'phone_number')
    ids = [row[0] for row in rows.order_by('-datetime_from', '-id').iterator() if same(row)]
    return list(Reservation.objects.filter(id__in=ids[:500]).order_by('-datetime_from', '-id'))


def same_name(reservation, other):
    """A phone may be shared at home, so what belongs to another name must be told apart."""
    words = lambda r: sorted(_name_key(r.name_surname).split())
    return words(reservation) == words(other)


def past_notes(reservation, others, limit=3):
    """The last visits with a note (of the salon or of the client), own ones first."""
    now, notes = datetime.now(), []
    for other in others:
        if other.datetime_to >= now or other.status in CANCELLED_STATUSES or not (other.personal_note or other.special_request):
            continue
        no_show, personal_note = split_no_show(other.personal_note)
        notes.append({
            'id': other.id,
            'date': other.datetime_from.strftime('%Y-%m-%d'),
            'name': '' if same_name(reservation, other) else other.name_surname,
            'no_show': no_show,
            'personal_note': personal_note,
            'special_request': other.special_request or '',
        })
    notes.sort(key=lambda note: bool(note['name']))
    return notes[:limit]


def client_of(reservation, others):
    """The client for another reservation, in the form the picker has. What the reservation does not say is filled in from the saved
    contact of the same person; `saved` = it says something else, or it is not sure whose it is, so the admin decides."""
    person = AlreadyMadeReservation.objects.filter(name_surname=reservation.name_surname).first()
    mine = _contact(reservation.email, reservation.phone_number)
    saved = _contact(person.email, person.phone_number) if person else ('', '')
    same = _shares(saved, mine)
    differs = same and any(theirs and own and theirs != own for theirs, own in zip(saved, mine)) if any(mine) else any(saved)
    now = datetime.now()
    ahead = [r for r in (reservation, *others) if r.datetime_from > now and r.status not in CANCELLED_STATUSES and same_name(reservation, r)]
    following = min(ahead, key=lambda r: r.datetime_from, default=None)
    return {
        'id': f'r{reservation.id}',
        'name_surname': reservation.name_surname,
        'email': reservation.email or (person.email if same else '') or '',
        'phone': reservation.phone_number or (person.phone_number if same else '') or '',
        'last': None,
        'next': _visit({field: getattr(following, field) for field in ('datetime_from', 'datetime_to', 'massage_name', 'worker')}) if following else None,
        'saved': {'email': person.email or '', 'phone': person.phone_number or ''} if differs else None,
    }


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
            'contact': _contact(saved.email, saved.phone_number), 'last': None, 'next': None,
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
        contact = _contact(row['email'], row['phone_number'])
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

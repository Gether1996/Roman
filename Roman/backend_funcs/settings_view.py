import json
from collections import Counter
from django.core import signing
from django.db import transaction
from django.http import JsonResponse
import configparser
from viewer.models import TurnedOffDay
from Roman.backend_funcs.reservation import slot_blocking_reservations
from Roman.backend_funcs.system_config import reload_config, save_config
from Roman.backend_funcs.audit import change, log_change, config_label
from datetime import date, datetime, time, timedelta

config = configparser.ConfigParser()


def _require_superuser(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    return None


import re as _re

_TIME_RE = _re.compile(r'^([01]\d|2[0-3]):[0-5]\d\Z')
VALID_DAY_LABELS = ('Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday')


def _refused(code, message_sk, message_en, status=400, **extra):
    return JsonResponse({'status': 'error', 'error_code': code, 'message_sk': message_sk, 'message_en': message_en, **extra}, status=status)


def _wrong_method():
    return _refused('METHOD_NOT_ALLOWED', 'Nesprávna metóda.', 'Method not allowed.', 405)


def _read_json(request):
    """-> (dict, None) or (None, error response)"""
    try:
        data = json.loads(request.body)
    except ValueError:
        data = None
    if isinstance(data, dict):
        return data, None
    return None, _refused('INVALID_JSON', 'Požiadavka je poškodená. Obnovte stránku a skúste to znova.', 'The request is damaged. Reload the page and try again.')


def _validate_positive_int(value, max_val=None):
    """Return integer if value is a valid positive integer string, else None."""
    try:
        n = int(str(value))
    except (TypeError, ValueError):
        return None
    if n < 1:
        return None
    if max_val is not None and n > max_val:
        return None
    return n


def save_settings(request):
    denied = _require_superuser(request)
    if denied:
        return denied
    if request.method == 'POST':
        reload_config(config)
        before = {s: dict(config.items(s)) for s in config.sections()}
        json_data, refused = _read_json(request)
        if refused:
            return refused

        days_of_week = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

        days_ahead_roman = json_data.get('days_ahead_roman')
        selected_days_roman = json_data.get('selected_days_roman')

        days_ahead_evka = json_data.get('days_ahead_evka')
        selected_days_evka = json_data.get('selected_days_evka')

        files_per_page = json_data.get('files_per_page')

        # The days are stored under their English names whatever the language of the page is; an unknown one must not be dropped silently.
        for days in (selected_days_roman, selected_days_evka):
            if days is not None and (not isinstance(days, list) or any(day not in VALID_DAY_LABELS for day in days)):
                return _refused('INVALID_DAYS', 'Pracovné dni sa nepodarilo prečítať. Obnovte stránku a skúste to znova.',
                                'The working days could not be read. Reload the page and try again.')

        for key, minimum, maximum in (('break_minutes', 0, 120), ('public_lead_days', 0, 30), ('admin_days_ahead', 7, 730)):
            if json_data.get(key) is not None:
                try:
                    value = int(json_data.get(key))
                except (TypeError, ValueError):
                    value = None
                if value is None or value < minimum or value > maximum:
                    return _refused('INVALID_VALUE', f'Hodnota musí byť medzi {minimum} a {maximum}.', f'The value must be between {minimum} and {maximum}.', field=key)
                if 'settings' not in config:
                    config.add_section('settings')
                config.set('settings', key, str(value))

        if files_per_page is not None:
            validated = _validate_positive_int(files_per_page, max_val=500)
            if validated is None:
                return _refused('INVALID_VALUE', 'Zadajte celé číslo od 1 do 500.', 'Enter a whole number from 1 to 500.', field='files_per_page')
            config.set('settings', 'reservations_per_page', str(validated))

        if days_ahead_roman is not None:
            validated = _validate_positive_int(days_ahead_roman, max_val=365)
            if validated is None:
                return _refused('INVALID_VALUE', 'Zadajte celé číslo od 1 do 365.', 'Enter a whole number from 1 to 365.', field='days_ahead_roman')
            config.set('settings-roman', 'days_ahead', str(validated))
        if selected_days_roman is not None:
            config.set('settings-roman', 'working_days', str(selected_days_roman))

        for day in days_of_week:
            time_from_key_roman = f'time_from_roman_{day}'
            time_to_key_roman = f'time_to_roman_{day}'
            time_from_key_evka = f'time_from_evka_{day}'
            time_to_key_evka = f'time_to_evka_{day}'
            for key, section, field in [
                (time_from_key_roman, 'settings-roman', f'{day}_starting_hour'),
                (time_to_key_roman, 'settings-roman', f'{day}_ending_hour'),
                (time_from_key_evka, 'settings-evka', f'{day}_starting_hour'),
                (time_to_key_evka, 'settings-evka', f'{day}_ending_hour'),
            ]:
                val = json_data.get(key)
                if val:
                    if not _TIME_RE.match(str(val)):
                        return _refused('INVALID_TIME', 'Čas zadajte v tvare HH:MM.', 'Enter the time as HH:MM.', field=key)
                    config.set(section, field, val)

        if days_ahead_evka is not None:
            validated = _validate_positive_int(days_ahead_evka, max_val=365)
            if validated is None:
                return _refused('INVALID_VALUE', 'Zadajte celé číslo od 1 do 365.', 'Enter a whole number from 1 to 365.', field='days_ahead_evka')
            config.set('settings-evka', 'days_ahead', str(validated))
        if selected_days_evka is not None:
            config.set('settings-evka', 'working_days', str(selected_days_evka))

        # Settings live in the database now (formerly config.ini, which was lost on container rebuilds).
        save_config(config)
        after = {s: dict(config.items(s)) for s in config.sections()}
        diffs = [change(f'{s}.{k}', config_label(s, k), before.get(s, {}).get(k, ''), v)
                 for s, values in after.items() for k, v in values.items() if before.get(s, {}).get(k) != v]
        if diffs:
            area = 'settings' if all(d['field'].startswith('settings.') for d in diffs) else 'schedule'
            who = sorted({d['label'].split(':')[0] for d in diffs})
            log_change(request, 'update', area, ('Zmenené rezervačné pravidlá' if area == 'settings' else 'Zmenený rozvrh – ' + ', '.join(who)),
                       object_type='Config', changes=diffs)

        return JsonResponse({'status': 'success'})
    return _wrong_method()


# ------------------------------------------------------------------ days off
MAX_DAYS_AT_ONCE = 366
UNDO_SALT = 'turned-off-days'
UNDO_MAX_AGE = 24 * 60 * 60


def _off_key(day):
    return day.worker, day.date, day.whole_day, day.time_from, day.time_to


def _off_labels(days):
    """['Roman: 10. 02. 2027 – 12. 02. 2027 (celý deň)', …] for the history, days in a row together"""
    runs = []
    for worker, day, whole_day, time_from, time_to in sorted(days, key=lambda k: (k[0], not k[2], k[3] or time.min, k[4] or time.min, k[1])):
        scope = (worker, whole_day, time_from, time_to)
        if runs and runs[-1][0] == scope and (day - runs[-1][2]).days <= 1:
            runs[-1][2] = day
        else:
            runs.append([scope, day, day])
    return [f'{worker}: {first:%d. %m. %Y}' + (f' – {last:%d. %m. %Y}' if last != first else '')
            + (' (celý deň)' if whole_day or not (time_from and time_to) else f' ({time_from:%H:%M} – {time_to:%H:%M})')
            for (worker, whole_day, time_from, time_to), first, last in sorted(runs, key=lambda r: r[1])]


def _reservations_during(workers, date_from, date_to, time_from, time_to):
    """Reservations of these therapists that are not over yet and fall into the time off."""
    found = slot_blocking_reservations(worker__in=workers, datetime_to__gt=datetime.now(), datetime_from__gte=datetime.combine(date_from, time.min),
                                       datetime_from__lt=datetime.combine(date_to + timedelta(days=1), time.min)).order_by('datetime_from')
    if time_from:
        found = [r for r in found if r.datetime_from < datetime.combine(r.datetime_from.date(), time_to)
                 and r.datetime_to > datetime.combine(r.datetime_from.date(), time_from)]
    return [{'id': r.id, 'date': f'{r.datetime_from:%Y-%m-%d}', 'time_from': f'{r.datetime_from:%H:%M}', 'time_to': f'{r.datetime_to:%H:%M}',
             'name_surname': r.name_surname, 'worker': r.worker, 'waiting': not r.active} for r in found]


def add_turned_off_day(request):
    """`worker` or `workers`. What is already there exactly the same is not added again. With `check_reservations`
    nothing is added when there are reservations in that time, they are returned instead (409 HAS_RESERVATIONS)."""
    denied = _require_superuser(request)
    if denied:
        return denied
    if request.method != 'POST':
        return _wrong_method()
    json_data, refused = _read_json(request)
    if refused:
        return refused

    workers = json_data.get('workers') or [json_data.get('worker')]
    if not isinstance(workers, list) or any(worker not in ('Roman', 'Evka') for worker in workers):
        return _refused('INVALID_WORKER', 'Vyberte terapeuta.', 'Choose the therapist.', field='worker')
    if not json_data.get('date_from') or not json_data.get('date_to'):
        return _refused('MISSING_FIELD', 'Vyberte dátum od aj do.', 'Choose both dates.', field='date')
    try:
        date_from = datetime.strptime(json_data['date_from'], '%Y-%m-%d').date()
        date_to = datetime.strptime(json_data['date_to'], '%Y-%m-%d').date()
    except (TypeError, ValueError):
        return _refused('INVALID_DATE', 'Dátum nie je platný.', 'The date is not valid.', field='date')
    if date_to < date_from:
        return _refused('INVALID_DATE', 'Dátum „do“ je pred dátumom „od“.', 'The end date is before the start date.', field='date')
    if (date_to - date_from).days >= MAX_DAYS_AT_ONCE:
        return _refused('TOO_LONG', f'Naraz sa dá pridať najviac {MAX_DAYS_AT_ONCE} dní.', f'At most {MAX_DAYS_AT_ONCE} days can be added at once.', field='date')

    whole_day, time_from, time_to = bool(json_data.get('whole_day')), None, None
    if not whole_day:
        if not json_data.get('time_from') or not json_data.get('time_to'):
            return _refused('MISSING_FIELD', 'Zadajte čas od aj do.', 'Enter both times.', field='time')
        if not _TIME_RE.match(str(json_data['time_from'])) or not _TIME_RE.match(str(json_data['time_to'])):
            return _refused('INVALID_TIME', 'Čas zadajte v tvare HH:MM.', 'Enter the time as HH:MM.', field='time')
        time_from, time_to = time.fromisoformat(json_data['time_from']), time.fromisoformat(json_data['time_to'])
        if time_to <= time_from:
            return _refused('INVALID_TIME', 'Čas „do“ musí byť po čase „od“.', 'The end time must be after the start time.', field='time')

    if json_data.get('check_reservations'):
        reservations = _reservations_during(workers, date_from, date_to, time_from, time_to)
        if reservations:
            return _refused('HAS_RESERVATIONS', 'Na tento čas už sú rezervácie.', 'There are already reservations in this time.', 409, reservations=reservations)

    days = [TurnedOffDay(worker=worker, date=date_from + timedelta(days=n), whole_day=whole_day, time_from=time_from, time_to=time_to)
            for worker in dict.fromkeys(workers) for n in range((date_to - date_from).days + 1)]
    with transaction.atomic():
        known = {_off_key(day) for day in TurnedOffDay.objects.filter(worker__in=workers, date__range=(date_from, date_to))}
        created = [day for day in days if _off_key(day) not in known]
        TurnedOffDay.objects.bulk_create(created)
    for label in _off_labels(map(_off_key, created)):
        log_change(request, 'create', 'days_off', f'Pridané voľno – {label}', object_type='TurnedOffDay')
    return JsonResponse({'status': 'success', 'created': len(created), 'existing': len(days) - len(created)})


def _delete_days(request, ids):
    """What is gone already does not matter. `undo` is a signed list of what was deleted, for restore_turned_off_days."""
    if not isinstance(ids, list) or not ids or any(isinstance(i, bool) or not str(i).isdecimal() or len(str(i)) > 18 for i in ids):
        return _refused('INVALID_IDS', 'Nie je vybrané, čo sa má vymazať.', 'Nothing to delete has been chosen.')
    ids = {int(i) for i in ids}
    with transaction.atomic():
        days = list(TurnedOffDay.objects.select_for_update().filter(id__in=ids))
        keys = [_off_key(day) for day in days]
        # How many of the same there were: the undo fills up to that number, so it can never double anything.
        wanted = Counter(_off_key(day) for day in TurnedOffDay.objects.filter(date__in={day.date for day in days}))
        TurnedOffDay.objects.filter(id__in=[day.id for day in days]).delete()
    for label in _off_labels(keys):
        log_change(request, 'delete', 'days_off', f'Odstránené voľno – {label}', object_type='TurnedOffDay')
    undo = [[worker, day.isoformat(), whole, a and a.isoformat(), b and b.isoformat(), count, wanted[(worker, day, whole, a, b)]]
            for (worker, day, whole, a, b), count in Counter(keys).items()]
    return JsonResponse({'status': 'success', 'deleted': len(days), 'missing': len(ids) - len(days),
                         'undo': signing.dumps(undo, salt=UNDO_SALT, compress=True) if undo else ''})


def delete_turned_off_day(request):
    denied = _require_superuser(request)
    if denied:
        return denied
    if request.method != 'DELETE':
        return _wrong_method()
    json_data, refused = _read_json(request)
    return refused or _delete_days(request, [json_data.get('turnedOffDayId')])


def delete_turned_off_days(request):
    denied = _require_superuser(request)
    if denied:
        return denied
    if request.method != 'DELETE':
        return _wrong_method()
    json_data, refused = _read_json(request)
    return refused or _delete_days(request, json_data.get('ids'))


def restore_turned_off_days(request):
    """Puts back exactly what the deletion with this `undo` removed. What somebody has added again meanwhile stays single."""
    denied = _require_superuser(request)
    if denied:
        return denied
    if request.method != 'POST':
        return _wrong_method()
    json_data, refused = _read_json(request)
    if refused:
        return refused
    try:
        undo = signing.loads(str(json_data.get('undo') or ''), salt=UNDO_SALT, max_age=UNDO_MAX_AGE)
    except signing.BadSignature:
        return _refused('UNDO_EXPIRED', 'Vrátiť sa to už nedá. Pridajte voľno znova.', 'This can no longer be undone. Please add the time off again.')
    created = []
    with transaction.atomic():
        for worker, day, whole_day, time_from, time_to, count, wanted in undo:
            same = {'worker': worker, 'date': date.fromisoformat(day), 'whole_day': whole_day,
                    'time_from': time_from and time.fromisoformat(time_from), 'time_to': time_to and time.fromisoformat(time_to)}
            missing = wanted - TurnedOffDay.objects.filter(**{k if v is not None else f'{k}__isnull': v if v is not None else True for k, v in same.items()}).count()
            created += [TurnedOffDay(**same) for _ in range(min(count, missing))]
        TurnedOffDay.objects.bulk_create(created)
    for label in _off_labels(map(_off_key, created)):
        log_change(request, 'restore', 'days_off', f'Vrátené voľno – {label}', object_type='TurnedOffDay')
    return JsonResponse({'status': 'success', 'restored': len(created)})

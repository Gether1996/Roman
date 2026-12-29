import ast
import json
from datetime import datetime, timedelta
from statistics import mean

from django.conf import settings
from django.http import JsonResponse
from django.utils.translation import activate

from viewer.models import (
    GalleryPhoto,
    Reservation,
    Review,
    TurnedOffDay,
    VoucherPhoto,
)
from Roman.backend_funcs.reservation import CANCELLED_STATUSES, admin_days_ahead, booking_break, public_lead_days
from Roman.backend_funcs.clients import client_options
from Roman.backend_funcs.content import public_content, get_section
from Roman.backend_funcs.system_config import load_config
from Roman.backend_funcs.audit import log_change

CALENDAR_PAST_DAYS = 60  # how far back /calendar_view_admin/ goes


def get_request_language(request):
    language_code = request.session.get('django_language', 'sk')
    activate(language_code)
    return language_code


def static_file_url(file_field):
    value = str(file_field or '')
    if not value:
        return ''
    if value.startswith('static/'):
        return f'/{value}'
    try:
        return file_field.url
    except ValueError:
        return value if value.startswith('/') else f'/{value}'


def switch_language(request, language_code):
    if request.method == 'POST':
        if language_code not in ('sk', 'en'):
            return JsonResponse({"status": "error", "message_sk": "Neznámy jazyk.", "message_en": "Unknown language."}, status=400)
        activate(language_code)
        request.session['django_language'] = language_code
        return JsonResponse({"status": "success"})
    return JsonResponse({"status": "error", "message_sk": "Nesprávna metóda.", "message_en": "Invalid method."})


def bootstrap(request):
    language_code = get_request_language(request)
    user = request.user

    return JsonResponse({
        'is_authenticated': user.is_authenticated,
        'is_superuser': user.is_superuser if user.is_authenticated else False,
        'language': language_code,
        'content': public_content(),
        'booking_rules': {'lead_days': public_lead_days()},
        # Empty photo sections are not rendered, so the menu must not link to them.
        'home_media': {
            'gallery': GalleryPhoto.objects.filter(is_visible=True).exists(),
            'vouchers': VoucherPhoto.objects.filter(is_visible=True).exists(),
        },
        'server_now': datetime.now().strftime('%Y-%m-%dT%H:%M:%S'),
        'user': {
            'email': user.email if user.is_authenticated else '',
            'name': getattr(user, 'name', '') if user.is_authenticated else '',
            'surname': getattr(user, 'surname', '') if user.is_authenticated else '',
            'phone_number': getattr(user, 'phone_number', '') if user.is_authenticated else '',
        }
    })


def homepage_data(request):
    get_request_language(request)

    photos = [
        {
            'id': photo.id,
            'src': static_file_url(photo.photo),
            'alt': photo.caption or '',
            'caption': photo.caption,
        }
        for photo in GalleryPhoto.objects.filter(is_visible=True).order_by('order', 'id')
    ]
    vouchers = [
        {
            'id': voucher.id,
            'src': static_file_url(voucher.photo),
            'alt': voucher.caption or '',
            'caption': voucher.caption,
        }
        for voucher in VoucherPhoto.objects.filter(is_visible=True).order_by('order', 'id')
    ]

    reviews = Review.objects.filter(is_visible=True).order_by('-created_at')[:15]
    enriched_reviews = []

    for review in reviews:
        enriched_reviews.append({
            'id': review.id,
            'worker': review.worker,
            'name_surname': review.name_surname,
            'message': review.message,
            'stars': review.stars,
            'created_at': review.created_at.strftime('%d.%m.%Y %H:%M'),
        })

    recent_roman_stars = [review['stars'] for review in enriched_reviews[:10] if review['worker'] == 'roman']
    recent_evka_stars = [review['stars'] for review in enriched_reviews[:10] if review['worker'] == 'evka']

    return JsonResponse({
        'photos': photos,
        'vouchers': vouchers,
        'reviews': enriched_reviews,
        'roman_avg': round(mean(recent_roman_stars), 2) if recent_roman_stars else 0,
        'evka_avg': round(mean(recent_evka_stars), 2) if recent_evka_stars else 0,
    })


def reservation_bootstrap(request):
    get_request_language(request)

    # Saved customers contain personal data – only the admin may see them.
    user_options = []
    if request.user.is_authenticated and request.user.is_superuser:
        user_options = client_options()

    prefill = {
        'name_surname': '',
        'email': '',
        'phone': '',
    }

    if request.user.is_authenticated and not request.user.is_superuser:
        prefill = {
            'name_surname': f'{request.user.name} {request.user.surname}'.strip(),
            'email': request.user.email or '',
            'phone': request.user.phone_number or '',
        }

    return JsonResponse({
        'user_options': user_options,
        'prefill': prefill,
    })


def client_status(reservation):
    status = reservation.status or ''
    if status.startswith('Zrušená') or (not reservation.active and reservation.cancellation_reason):
        return 'cancelled_by_client' if status == 'Zrušená zákazníkom' else 'cancelled_by_salon'
    return 'approved' if reservation.active or status == 'Schválená' else 'pending'


def my_reservations(request):
    get_request_language(request)

    if not request.user.is_authenticated:
        return JsonResponse({'status': 'error', 'message_sk': 'Nie ste prihlásený.', 'message_en': 'You are not signed in.'}, status=401)

    # Only the account decides. The e-mail typed in the registration is not verified, so it proves nothing;
    # older reservations are attached in claim_reservations.py.
    reservations = Reservation.objects.filter(user=request.user).order_by('-datetime_from')
    data = [
        {
            'id': reservation.id,
            'massage_name': reservation.massage_name or '',
            'worker': reservation.worker,
            'date': reservation.datetime_from.strftime('%Y-%m-%d'),
            'time_from': reservation.datetime_from.strftime('%H:%M'),
            'time_to': reservation.datetime_to.strftime('%H:%M'),
            'duration': int((reservation.datetime_to - reservation.datetime_from).total_seconds() // 60),
            'status': client_status(reservation),
            'is_past': datetime.now() > reservation.datetime_to,
            'special_request': reservation.special_request or '',
            'cancellation_reason': reservation.cancellation_reason or '',
        }
        for reservation in reservations
    ]
    return JsonResponse({'reservations': data})


def parse_working_days(raw_value):
    try:
        parsed = ast.literal_eval(raw_value)
        return parsed if isinstance(parsed, list) else []
    except (SyntaxError, ValueError):
        return []


def settings_bootstrap(request):
    get_request_language(request)

    if not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'},
                            status=403 if request.user.is_authenticated else 401)

    config = load_config()

    if 'settings-roman' not in config or 'settings-evka' not in config or 'settings' not in config:
        return JsonResponse({'status': 'error', 'message_sk': 'Na serveri chýbajú nastavenia.', 'message_en': 'The settings are missing on the server.'}, status=503)

    days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

    def worker_payload(worker_key):
        return {
            'days_ahead': int(config[worker_key]['days_ahead']),
            'working_days': parse_working_days(config[worker_key]['working_days']),
            'hours': {
                day: {
                    'start': str(config[worker_key][f'{day}_starting_hour']),
                    'end': str(config[worker_key][f'{day}_ending_hour']),
                }
                for day in days
            }
        }

    turned_off_days = [
        {
            'id': day.id,
            'worker': day.worker,
            'date': day.formatted_date(),
            'whole_day': day.whole_day,
            'time_range': day.formatted_time_range(),
            'date_iso': day.date.strftime('%Y-%m-%d'),
            'time_from': day.time_from.strftime('%H:%M') if day.time_from else '',
            'time_to': day.time_to.strftime('%H:%M') if day.time_to else '',
        }
        for day in TurnedOffDay.objects.all().order_by('-date')
    ]

    return JsonResponse({
        'roman': worker_payload('settings-roman'),
        'evka': worker_payload('settings-evka'),
        'turned_off_days': turned_off_days,
        'reservations_per_page': int(config['settings']['reservations_per_page']),
        'rules': {
            'break_minutes': int(booking_break().total_seconds() // 60),
            'public_lead_days': public_lead_days(),
            'admin_days_ahead': admin_days_ahead(),
        },
    })


def admin_calendar_data(request):
    get_request_language(request)

    if not request.user.is_authenticated:
        return JsonResponse({'status': 'error', 'message_sk': 'Nie ste prihlásený.', 'message_en': 'You are not signed in.'}, status=401)
    if not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)

    # Everything ahead and the last 60 days; the page says about the older ones that they are not here.
    first_day = datetime.now().date() - timedelta(days=CALENDAR_PAST_DAYS)
    # Only show reservations that actually occupy a slot (pending or approved).
    # Cancelled ones have freed the slot, so they must not appear on the calendar.
    shown_reservations = Reservation.objects.filter(
        datetime_from__gte=datetime.combine(first_day, datetime.min.time())
    ).exclude(status__in=CANCELLED_STATUSES)
    events = []

    for reservation in shown_reservations:
        events.append({
            'id': reservation.id,
            'title': reservation.name_surname,
            'start': reservation.datetime_from.isoformat(),
            'end': reservation.datetime_to.isoformat(),
            'borderColor': reservation.get_color(),
            'backgroundColor': reservation.get_color(),
            'textColor': 'white',
            'extendedProps': {
                'worker': reservation.worker,
                'phone': reservation.phone_number,
                'email': reservation.email,
                'active': "True" if reservation.active else "False",
                'massage_name': reservation.massage_name,
                'special_request': reservation.special_request or '',
                'personal_note': reservation.personal_note or '',
            }
        })

    return JsonResponse({'events': events, 'first_day': first_day.isoformat()})


def add_review(request):
    get_request_language(request)
    if request.method != 'POST':
        return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'}, status=405)
    try:
        json_data = json.loads(request.body)
    except (json.JSONDecodeError, ValueError):
        return JsonResponse({'status': 'error', 'message_sk': 'Neplatný formát dát.', 'message_en': 'Invalid data format.'}, status=400)

    if not get_section('sections').get('reviews', {}).get('allow_new', True):
        return JsonResponse({'status': 'error', 'message_sk': 'Pridávanie hodnotení je momentálne vypnuté.', 'message_en': 'Adding reviews is switched off at the moment.'}, status=403)
    if json_data.get('website'):  # honeypot field – bots fill it, humans never see it
        return JsonResponse({'status': 'success'}, status=200)

    name = json_data.get('name_surname')
    message = json_data.get('message')
    stars = json_data.get('stars')
    worker = json_data.get('worker')

    if not name or not message or not stars or not worker:
        return JsonResponse({'status': 'error', 'message_sk': 'Vyplňte všetky polia hodnotenia.', 'message_en': 'Please complete all review fields.'}, status=400)
    if str(worker).lower() not in ('roman', 'evka'):
        return JsonResponse({'status': 'error', 'message_sk': 'Neplatný terapeut.', 'message_en': 'Invalid therapist.'}, status=400)
    if not json_data.get('consent'):
        return JsonResponse({'status': 'error', 'message_sk': 'Prosím, potvrďte súhlas so zverejnením hodnotenia.', 'message_en': 'Please agree to the publication of your review.'}, status=400)

    if len(str(name)) > 150:
        return JsonResponse({'status': 'error', 'message_sk': 'Meno je príliš dlhé, najviac 150 znakov.', 'message_en': 'The name is too long, 150 characters at most.'}, status=400)
    if len(str(message)) > 1000:
        return JsonResponse({'status': 'error', 'message_sk': 'Správa je príliš dlhá, najviac 1000 znakov.', 'message_en': 'The message is too long, 1000 characters at most.'}, status=400)

    try:
        stars = int(stars)
        if stars < 1 or stars > 5:
            return JsonResponse({'status': 'error', 'message_sk': 'Hodnotenie musí byť od 1 do 5.', 'message_en': 'The rating must be from 1 to 5.'}, status=400)
    except ValueError:
        return JsonResponse({'status': 'error', 'message_sk': 'Hodnotenie musí byť od 1 do 5.', 'message_en': 'The rating must be from 1 to 5.'}, status=400)

    review = Review.objects.create(
        name_surname=name,
        message=message,
        stars=stars,
        worker=worker.lower(),
        created_at=datetime.now(),
    )
    log_change(request, 'create', 'review', f'Nové hodnotenie ({stars}★, {worker.capitalize()}) od {name}: „{str(message)[:120]}“',
               obj=review, actor_name=name)

    return JsonResponse({'status': 'success'}, status=200)


def delete_review(request, id):
    get_request_language(request)

    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)

    if request.method == 'DELETE':
        try:
            review = Review.objects.get(id=id)
            log_change(request, 'delete', 'review', f'Vymazané hodnotenie od {review.name_surname}: „{review.message[:120]}“', obj=review)
            review.delete()
            return JsonResponse({'status': 'success'})
        except Review.DoesNotExist:
            return JsonResponse({'status': 'error', 'message_sk': 'Hodnotenie sa nenašlo.', 'message_en': 'Review not found.'})
    return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'})

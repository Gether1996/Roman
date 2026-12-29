import logging
from datetime import datetime

from django.conf import settings
from django.core.paginator import Paginator, EmptyPage, PageNotAnInteger
from django.db.models import Q
from django.http import HttpResponse, JsonResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.shortcuts import render
from django.template.loader import render_to_string
from django.utils.decorators import decorator_from_middleware
from django.utils.translation import activate
from django.views.decorators.csrf import csrf_exempt, ensure_csrf_cookie
from Roman.backend_funcs.content import get_content
from Roman.backend_funcs.content_defaults import DEFAULT_CONTENT
from Roman.backend_funcs.system_config import load_config
from Roman.backend_funcs.audit import log_change, reservation_label
from Roman.backend_funcs.emails import contact_details, email_client, one_line, phone_link, service_names, term_parts
from Roman.backend_funcs.reservation import CANCELLED_STATUSES, approve_waiting, check_approve_token, prepare_reservation_data
from viewer.models import Reservation

logger = logging.getLogger(__name__)


def page_language(request):
    """The language chosen on the website. Without a session (no database) Slovak, so an error page always opens."""
    try:
        return 'en' if request.session.get('django_language') == 'en' else 'sk'
    except Exception:
        return 'sk'


def server_error(request):
    """The page for a failure of the server (500). The database may be what has failed, so nothing here needs it; without the session
    the language is not known and the page says it in both."""
    try:
        request.session.get('django_language')
        both = False
    except Exception:
        both = True
    response = error_page(request, 500, ('Na webe nastala chyba', 'Skúste to, prosím, znova o chvíľu.'),
                          ('Something went wrong on the website', 'Please try again in a moment.'), retry=True, both=both)
    response['Referrer-Policy'] = 'no-referrer'  # the address may carry a signed link
    return response


def error_page(request, status, sk, en, **context):
    """`sk` and `en` are (heading, one sentence)."""
    lang = page_language(request)
    message, detail = en if lang == 'en' else sk
    # Without the request: its context processors read the session
    return HttpResponse(render_to_string('error.html', {'lang': lang, 'message': message, 'detail': detail, **context}), status=status)


def page_not_found(request, exception=None):
    return error_page(request, 404, ('Stránka sa nenašla', 'Adresa je nesprávna alebo stránka už neexistuje.'),
                      ('Page not found', 'The address is wrong or the page no longer exists.'))


def get_all_reservations_data(request):
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    config = load_config()
    filters = {
        'name_surname': request.GET.get('name_surname', ''),
        'email': request.GET.get('email', ''),
        'phone_number': request.GET.get('phone_number', ''),
        'date': request.GET.get('date', ''),
        'slot': request.GET.get('slot', ''),
        'worker': request.GET.get('worker', ''),
        'created_at': request.GET.get('created_at', ''),
        'special_request': request.GET.get('special_request', ''),
        'status': request.GET.get('status', ''),
    }

    reservations_per_page = int(config['settings']['reservations_per_page'])
    try:  # a phone asks for shorter pages than the setting
        per_page = max(1, min(reservations_per_page, int(request.GET.get('max_per_page') or reservations_per_page)))
    except ValueError:
        per_page = reservations_per_page
    now = datetime.now()
    waiting = Reservation.objects.filter(active=False, datetime_to__gte=now).exclude(status__in=CANCELLED_STATUSES)
    all_reservations_obj = Reservation.objects.all()
    when = request.GET.get('when', 'all')
    if when == 'upcoming':  # what is going to happen; the cancelled ones only when they are asked for
        all_reservations_obj = all_reservations_obj.filter(datetime_to__gte=now)
        if not filters['status']:
            all_reservations_obj = all_reservations_obj.exclude(status__in=CANCELLED_STATUSES)
    elif when == 'past':
        all_reservations_obj = all_reservations_obj.filter(datetime_to__lt=now)
    sort_by = request.GET.get('sort_by', 'datetime_from')
    if sort_by not in ('datetime_from', 'created_at', 'name_surname', 'worker', 'status'):
        sort_by = 'datetime_from'
    order = request.GET.get('order', 'asc')

    if filters['name_surname']:
        all_reservations_obj = all_reservations_obj.filter(name_surname__icontains=filters['name_surname'])

    if filters['email']:
        all_reservations_obj = all_reservations_obj.filter(email__icontains=filters['email'])

    if filters['phone_number']:
        all_reservations_obj = all_reservations_obj.filter(phone_number__icontains=filters['phone_number'])

    if filters['worker']:
        all_reservations_obj = all_reservations_obj.filter(worker__icontains=filters['worker'])

    names = Q()  # more of them when an English page looks for the names it shows
    for name in filter(None, request.GET.getlist('type')):
        names |= Q(massage_name__icontains=name)
    all_reservations_obj = all_reservations_obj.filter(names)

    if filters['special_request']:
        all_reservations_obj = all_reservations_obj.filter(special_request__icontains=filters['special_request'])

    if filters['status']:
        all_reservations_obj = all_reservations_obj.filter(status__icontains=filters['status'])

    if filters['created_at']:
        all_reservations_obj_filtered = [
            reservation for reservation in all_reservations_obj
            if filters['created_at'] in reservation.get_created_at_string()
        ]
        all_reservations_obj = all_reservations_obj.filter(created_at__in=[reservation.created_at for reservation in all_reservations_obj_filtered])

    if filters['date']:
        all_reservations_obj_filtered = [
            reservation for reservation in all_reservations_obj
            if filters['date'] in reservation.get_date_string()
        ]
        all_reservations_obj = all_reservations_obj.filter(datetime_from__in=[reservation.datetime_from for reservation in all_reservations_obj_filtered])

    if filters['slot']:
        all_reservations_obj_filtered = [
            reservation for reservation in all_reservations_obj
            if filters['slot'] in reservation.get_time_range_string()
        ]
        all_reservations_obj = all_reservations_obj.filter(datetime_from__in=[reservation.datetime_from for reservation in all_reservations_obj_filtered])

    if order == 'asc' and sort_by:
        all_reservations_obj = all_reservations_obj.order_by(str(sort_by), 'id')
    elif order == 'desc' and sort_by:
        all_reservations_obj = all_reservations_obj.order_by(f'-{sort_by}', '-id')

    paginator = Paginator(all_reservations_obj, per_page)
    page = request.GET.get('page', 1)
    try:
        loaded_reservations = paginator.page(page)
    except PageNotAnInteger:
        loaded_reservations = paginator.page(1)
    except EmptyPage:
        loaded_reservations = paginator.page(paginator.num_pages)

    formatted_reservations = []
    for reservation in loaded_reservations:
        formatted_reservations.append(prepare_reservation_data(reservation))

    response_data = {
        'reservations': formatted_reservations,
        'pagination': {
            'current_page': loaded_reservations.number,
            'total_pages': paginator.num_pages,
            'total_files': paginator.count,
            'files_per_page': reservations_per_page,
            'has_previous': loaded_reservations.has_previous(),
            'has_next': loaded_reservations.has_next(),
        },
        # Regardless of the filters, the one that came last is the first
        'waiting': {
            'count': waiting.count(),
            'latest': [prepare_reservation_data(reservation) for reservation in waiting.order_by('-created_at', '-id')[:3]],
        },
    }
    return JsonResponse(response_data, safe=False)


class _ApproveCsrf(CsrfViewMiddleware):
    """The same check as everywhere else, only a refused click gets our page with the button instead of the English 403 of Django."""

    def _reject(self, request, reason):
        request.csrf_refused = True


@csrf_exempt  # checked by _ApproveCsrf
@decorator_from_middleware(_ApproveCsrf)
def approve_reservation_mail(request, reservation_id):
    """The page behind the link in the notification e-mail.

    Opening it changes nothing (mail scanners open links too), only the button (POST) approves. Security: e-mails carry
    a signed token, so reservations can't be approved by guessing IDs. Links from e-mails sent before the token existed keep
    working for reservations created before it (those have no consent timestamp), but show nothing about the client.
    """
    token = request.GET.get('t') or ''
    response = _approve_page(request, reservation_id, token)
    # The address has the signed token in it. "no-referrer" would make browsers send "Origin: null" with the form and the CSRF
    # check would refuse it, so the page with the form keeps the address on this website only.
    response['Referrer-Policy'] = 'same-origin' if getattr(response, 'has_form', False) else 'no-referrer'
    return response


def _approve_page(request, reservation_id, token):
    trusted = request.user.is_authenticated and request.user.is_superuser or check_approve_token(reservation_id, token)
    try:
        reserv = Reservation.objects.get(id=reservation_id)
    except Reservation.DoesNotExist:
        return error_page(request, 404, ('Rezervácia sa nenašla', 'Mohla byť medzitým vymazaná.'),
                          ('Reservation not found', 'It may have been deleted meanwhile.'), show_admin_link=True)

    if not trusted and (token or reserv.consent_at is not None):  # without a token: legacy link from an older e-mail
        return error_page(request, 403, ('Odkaz na schválenie neplatí', 'Rezerváciu nájdete v prehľade rezervácií. Po prihlásení ju tam môžete schváliť.'),
                          ('The approval link is not valid', 'You will find the reservation in the list. You can approve it there after signing in.'),
                          show_admin_link=True)

    refused = getattr(request, 'csrf_refused', False)
    lang = page_language(request)
    context = {'lang': lang, 'just_approved': False}
    if request.method == 'POST' and not refused:
        context['just_approved'] = approve_waiting(reserv)
        if context['just_approved']:
            log_change(request, 'approve', 'reservation', 'Schválená rezervácia (odkazom z e-mailu): ' + reservation_label(reserv),
                       obj=reserv, actor_name='Odkaz zo schvaľovacieho e-mailu')
            context['mail'] = email_client('confirmed', reserv)

    cancelled = reserv.status in CANCELLED_STATUSES
    waiting = not cancelled and not reserv.active
    context.update({
        'cancelled': cancelled,
        'cancelled_by_client': reserv.status == CANCELLED_STATUSES[0],
        'approved': reserv.active and not cancelled,
        'unverified': refused and waiting,
        'past': reserv.datetime_to < datetime.now(),
        'term': term_parts(reserv.datetime_from, reserv.datetime_to, reserv.worker),
        'service': service_names(reserv.massage_name)[lang == 'en'],
        'has_email': bool(reserv.email),
        'client': {
            'name': one_line(reserv.name_surname),
            'phone': one_line(reserv.phone_number),
            'phone_link': phone_link(reserv.phone_number),
            'email': one_line(reserv.email),
            'note': one_line(reserv.special_request),
            'reason': one_line(reserv.cancellation_reason) if cancelled else '',
        } if trusted else None,
    })
    response = render(request, 'approved_reservation.html', context)
    response.has_form = waiting
    return response


@ensure_csrf_cookie
def vue_app(request):
    # The administration is only in Slovak
    language_code = 'sk' if request.path.startswith('/sprava') else page_language(request)
    activate(language_code)
    meta = {'title': 'Masáže Vlčince', 'description': ''}
    try:
        content = get_content()
        general = content['general']
        meta['title'] = general['seo_title'].get(language_code) or general['seo_title'].get('sk') or general['site_name']
        meta['description'] = general['seo_description'].get(language_code) or general['seo_description'].get('sk') or ''
        meta['site_name'] = general['site_name']
    except Exception as exc:  # never break the page because of content
        logger.error('Content load failed: %s', exc)
        content = DEFAULT_CONTENT
    return render(request, 'vue_app.html', {
        'language_code': language_code,
        'meta': meta,
        'phones': contact_details(content['contact'])['phones'],  # for the message when the scripts or the data do not come
        'canonical': f"{getattr(settings, 'SITE_URL', '').rstrip('/')}{request.path}",
    })

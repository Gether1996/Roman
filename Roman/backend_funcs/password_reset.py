"""Forgotten password: a one-time link sent to the e-mail of the account.

- Tokens are Django's own (no extra table): valid for PASSWORD_RESET_TIMEOUT and
  worthless after the password changes.
- The link carries the token after '#', so browsers never send it to the server in
  an address: it stays out of access logs and of the Referer header. The page posts it.
- Nothing in the answer tells whether the account exists. That is also why the
  e-mail goes out in a thread: waiting for SMTP would give it away.
"""
import hashlib
import json
import logging
import re
import threading

from django.conf import settings
from django.contrib.auth import logout as django_logout
from django.contrib.auth.tokens import default_token_generator
from django.core.cache import cache
from django.core.mail import EmailMultiAlternatives, get_connection
from django.db import transaction
from django.http import JsonResponse
from django.template.loader import render_to_string
from django.utils.encoding import force_bytes, force_str
from django.utils.http import urlsafe_base64_decode, urlsafe_base64_encode

from accounts.models import CustomUser
from Roman.backend_funcs.audit import log_change
from Roman.backend_funcs.content import get_section
from Roman.backend_funcs.emails import contact_details
from Roman.backend_funcs.reservation import site_url

logger = logging.getLogger(__name__)

RESET_PATH = '/nove-heslo/'
MIN_PASSWORD_LENGTH = 8  # same as in registration
MAX_REQUESTS = 3
REQUESTS_WINDOW = 30 * 60
SMTP_TIMEOUT = 20


def _error(code, message_sk, message_en, status=400):
    return JsonResponse({'status': 'error', 'error_code': code, 'message_sk': message_sk, 'message_en': message_en}, status=status)


def _wrong_method():
    return _error('METHOD_NOT_ALLOWED', 'Zlý request.', 'Bad request.', 405)


def _invalid_link():
    return _error('INVALID_LINK', 'Odkaz na nové heslo už neplatí. Pošlite si nový.',
                  'This password link is no longer valid. Please request a new one.')


def _json_body(request):
    try:
        data = json.loads(request.body.decode('utf-8'))
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _over_limit(subject):
    """Counts one more request. The cache lives in the memory of each gunicorn process,
    so the real limit is approximate (up to MAX_REQUESTS per process)."""
    key = 'password-reset:' + hashlib.sha256(subject.encode('utf-8')).hexdigest()
    cache.add(key, 0, REQUESTS_WINDOW)
    try:
        return cache.incr(key) > MAX_REQUESTS
    except ValueError:  # expired between the two calls
        return False


def _in_background(func, *args):
    threading.Thread(target=func, args=args).start()


def _send_link(user, contact):
    """Runs in a thread – must not touch the database."""
    try:
        uid = urlsafe_base64_encode(force_bytes(user.pk))
        link = f'{site_url()}{RESET_PATH}#{uid}.{default_token_generator.make_token(user)}'
        context = {'link': link, 'state': 'Účet', 'contact': contact_details(contact)}
        message = EmailMultiAlternatives(
            subject='Nové heslo / New password',
            body=render_to_string('password_reset_email.txt', context),
            from_email=settings.EMAIL_HOST_USER,
            to=[user.email],  # never the typed address, databases may treat similar letters as equal
            connection=get_connection(timeout=SMTP_TIMEOUT),
        )
        message.attach_alternative(render_to_string('password_reset_email.html', context), 'text/html')
        message.send()
    except Exception as exc:
        # Only the kind of the error: its text could repeat parts of the message.
        logger.error('Password reset e-mail failed: %s', type(exc).__name__)


def password_reset_request(request):
    if request.method != 'POST':
        return _wrong_method()
    email = _json_body(request).get('email')
    email = email.strip() if isinstance(email, str) else ''
    if len(email) > 254 or not re.match(r'^[^\s@]+@[^\s@]+\.[^\s@]+$', email):
        return _error('INVALID_EMAIL', 'Prosím zadajte platný email.', 'Please enter a valid email.')

    # Counted for every address, whether it has an account or not.
    if _over_limit(f'email:{email.lower()}'):
        return _error('TOO_MANY_REQUESTS', 'O odkaz pre túto adresu ste už žiadali viackrát. Skúste to znova o pol hodiny.',
                      'You have already requested a link for this address several times. Please try again in half an hour.', 429)

    contact = get_section('contact')
    for user in CustomUser.objects.filter(email__iexact=email, is_active=True):
        if not _over_limit(f'user:{user.pk}'):
            _in_background(_send_link, user, contact)

    return JsonResponse({
        'status': 'success',
        'message_sk': 'Ak k tejto adrese existuje účet, o chvíľu na ňu príde odkaz na nové heslo.',
        'message_en': 'If there is an account with this address, a link to set a new password will arrive shortly.',
    })


def _user_of_link(data, lock=False):
    """The active account the link belongs to, or None. Does not use the token up."""
    users = CustomUser.objects.select_for_update() if lock else CustomUser.objects
    try:
        pk = int(force_str(urlsafe_base64_decode(str(data.get('uid') or ''))))
        user = users.filter(pk=pk, is_active=True).first()
    except (ValueError, OverflowError):
        return None
    return user if user and default_token_generator.check_token(user, str(data.get('token') or '')) else None


def password_reset_check(request):
    """Lets the page say that the link is old before the client types a new password."""
    if request.method != 'POST':
        return _wrong_method()
    user = _user_of_link(_json_body(request))
    if user is None:
        return _invalid_link()
    return JsonResponse({'status': 'success', 'email': user.email})


def password_reset_confirm(request):
    if request.method != 'POST':
        return _wrong_method()
    data = _json_body(request)
    password = data.get('password')
    signed_in_as = request.user.pk  # loaded now: after the change the old session would be dropped with its language
    with transaction.atomic():
        user = _user_of_link(data, lock=True)
        if user is None:
            return _invalid_link()
        if not isinstance(password, str) or len(password) < MIN_PASSWORD_LENGTH:
            return _error('PASSWORD_TOO_SHORT', 'Heslo musí obsahovať aspoň 8 znakov.',
                          'Password must contain at least 8 characters.')
        # The new hash ends every session of the account and makes the link useless.
        user.set_password(password)
        user.save(update_fields=['password'])

    if signed_in_as == user.pk:
        language = request.session.get('django_language')
        django_logout(request)
        if language:
            request.session['django_language'] = language
    log_change(request, 'update', 'account', f'Nové heslo cez odkaz z e-mailu: {user.email}', obj=user, actor_name=user.email)
    return JsonResponse({'status': 'success', 'message_sk': 'Heslo je zmenené.', 'message_en': 'Your password has been changed.'})

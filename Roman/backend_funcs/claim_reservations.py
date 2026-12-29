"""Older reservations of a client: booked without signing in or by phone, so they belong to no account.

The profile shows only `Reservation.user`, because nobody checks the e-mail typed in the registration. Who opens
the link sent to that address proves that the mailbox is really theirs:
- the link is signed for one account and its present address, valid for 1 hour, and nothing is stored;
- it carries the token after '#', so the token never gets into an address the server sees (see password_reset.py);
- opening it changes nothing, only the button on the page (POST) does, and only with that account signed in;
- nobody is told whether there are any reservations before that.
"""
import logging

from django.conf import settings
from django.core import signing
from django.core.mail import EmailMultiAlternatives, get_connection
from django.db.models import Q
from django.http import JsonResponse
from django.template.loader import render_to_string

from accounts.models import CustomUser
from Roman.backend_funcs.audit import log_change
from Roman.backend_funcs.content import get_section
from Roman.backend_funcs.emails import contact_details
from Roman.backend_funcs.password_reset import SMTP_TIMEOUT, _error, _json_body, _over_limit, _wrong_method
from Roman.backend_funcs.reservation import site_url
from viewer.models import Reservation

logger = logging.getLogger(__name__)

CLAIM_PATH = '/profile/'
CLAIM_MAX_AGE = 60 * 60


def _signer(user):
    # The account and the address are part of the salt: the link of another account or of an older address never fits
    return signing.TimestampSigner(salt=f'claim-reservations:{user.pk}:{user.email}')


def claim_token(user):
    return _signer(user).sign('claim')


def _is_valid(user, token):
    try:
        return _signer(user).unsign(str(token or ''), max_age=CLAIM_MAX_AGE) == 'claim'
    except signing.BadSignature:  # also an expired one
        return False


def _same_address(one, other):
    """Only the case of plain letters may differ. The database would accept similar letters too ('á' = 'a')."""
    one, other = (one or '').strip(), (other or '').strip()
    return one == other or (one.isascii() and other.isascii() and one.lower() == other.lower())


def _refusal(request):
    if request.method != 'POST':
        return _wrong_method()
    if not request.user.is_authenticated:
        return _error('NOT_SIGNED_IN', 'Najprv sa prihláste.', 'Please sign in first.', 401)
    if request.user.is_superuser:  # reservations of the clients belong to the overview, not to the admin's profile
        return _error('NOT_FOR_ADMIN', 'Administrátor nájde rezervácie v prehľade.', 'Admins find reservations in the overview.', 403)
    return None


def claim_request(request):
    """Sends the link to the address of the account, always with the same answer."""
    refusal = _refusal(request)
    if refusal:
        return refusal
    user = request.user
    # Per address, a new account with the same one does not start again
    if _over_limit(f'claim:{user.email.lower()}'):
        return _error('TOO_MANY_REQUESTS', 'O odkaz ste už žiadali viackrát. Skúste to znova o pol hodiny.',
                      'You have already requested the link several times. Please try again in half an hour.', 429)
    try:
        context = {'link': f'{site_url()}{CLAIM_PATH}#pripojit={claim_token(user)}', 'state': 'Účet',
                   'contact': contact_details(get_section('contact'))}
        message = EmailMultiAlternatives(
            subject='Pripojenie starších rezervácií / Your earlier reservations',
            body=render_to_string('claim_reservations_email.txt', context),
            from_email=settings.EMAIL_HOST_USER,
            to=[user.email],
            connection=get_connection(timeout=SMTP_TIMEOUT),
        )
        message.attach_alternative(render_to_string('claim_reservations_email.html', context), 'text/html')
        message.send()
    except Exception as exc:
        # Only the kind of the error: its text could repeat the message with the link.
        logger.error('Claim reservations e-mail failed: %s', type(exc).__name__)
        return _error('EMAIL_FAILED', 'E-mail sa nepodarilo odoslať. Skúste to, prosím, neskôr.',
                      'The e-mail could not be sent. Please try again later.', 502)
    return JsonResponse({'status': 'success'})


def claim_confirm(request):
    """Reservations with the address of the account that nobody has, or that the admin made for the client."""
    refusal = _refusal(request)
    if refusal:
        return refusal
    user = request.user
    if not _is_valid(user, _json_body(request).get('token')):
        return _error('INVALID_LINK', 'Odkaz už neplatí alebo patrí inému účtu.', 'This link is no longer valid or belongs to another account.')

    admins = list(CustomUser.objects.filter(is_superuser=True).values_list('pk', flat=True))
    free = Reservation.objects.filter(Q(user=None) | Q(user__in=admins))
    found = [pk for pk, email in free.filter(email__iexact=user.email).values_list('pk', 'email') if _same_address(email, user.email)]
    attached = free.filter(pk__in=found).update(user=user)
    if attached:
        log_change(request, 'update', 'account', f'Pripojené staršie rezervácie k účtu: {attached}', obj=user)
    return JsonResponse({'status': 'success', 'attached': attached})

from django.contrib.auth.hashers import make_password
from django.http import JsonResponse
from django.contrib.auth import login, authenticate
import json
from django.contrib.auth import logout as django_logout
from django.db import IntegrityError, transaction
from django.shortcuts import redirect
from accounts.models import CustomUser
from viewer.models import AlreadyMadeReservation
from Roman.backend_funcs.audit import log_change
from Roman.backend_funcs.claim_reservations import _same_address
from django.utils.translation import gettext_lazy as _
from django.utils.translation import activate
import re


def accounts_with(email):
    """Accounts with this address, letter case aside. Checked here too: the database may take similar letters for equal ('á' = 'a')."""
    return [user for user in CustomUser.objects.filter(email__iexact=email) if _same_address(user.email, email)]


def find_account(email):
    """The account that signs in with this address: the one written exactly so, otherwise the only one that differs just
    in letter case. When there are more of those, nobody (never guess whose account it is)."""
    found = accounts_with(email)
    matching = [user for user in found if user.email == email] or found
    return matching[0] if len(matching) == 1 else None


def _email_taken():
    return JsonResponse({'status': 'error', 'error_code': 'EMAIL_EXISTS', 'message_sk': 'S týmto e-mailom už účet existuje.',
                         'message_en': 'There is already an account with this e-mail.'}, status=400)


def login_api(request):
    activate(request.session.get('django_language', 'sk'))
    if request.method == 'POST':
        try:
            json_data = json.loads(request.body.decode('utf-8'))
        except (json.JSONDecodeError, ValueError):
            return JsonResponse({'status': 'error', 'message_sk': 'Neplatný formát dát.', 'message_en': 'Invalid data format.'}, status=400)
        email = json_data.get('email', '').strip()
        password = json_data.get('password', '')
        if not email or not password:
            return JsonResponse({'status': 'error', 'message_sk': 'Zadajte e-mail a heslo.', 'message_en': 'Please enter your e-mail and password.'}, status=400)
        account = find_account(email)
        if account:
            user = authenticate(request, email=account.email, password=password)
            if user is not None:
                login(request, user)
                if user.is_superuser:
                    log_change(request, 'login', 'account', 'Prihlásenie do administrácie')
                return JsonResponse({'status': 'success', 'message_sk': 'Prihlásenie úspešné.', 'message_en': 'Login successful.'})
            else:
                return JsonResponse({'status': 'error', 'error_code': 'WRONG_PASSWORD', 'message_sk': 'Nesprávne heslo.', 'message_en': 'Incorrect password.'}, status=400)
        else:
            return JsonResponse({'status': 'error', 'error_code': 'NO_ACCOUNT', 'message_sk': 'Účet s týmto e-mailom neexistuje.', 'message_en': 'There is no account with this e-mail.'}, status=400)
    return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'}, status=405)


def logout(request):
    language = request.session.get('django_language')
    django_logout(request)  # drops the whole session, the language is a choice of the visitor
    if language:
        request.session['django_language'] = language
    return redirect('homepage')


def registration(request):
    activate(request.session.get('django_language', 'sk'))
    if request.method == 'POST':
        try:
            json_data = json.loads(request.body.decode('utf-8'))

            name = json_data.get('name', '').strip()
            surname = json_data.get('surname', '').strip()
            email = json_data.get('email', '').strip()
            password = json_data.get('password', '')
            phone_number = json_data.get('phone_number', '').strip()

            # Validate required fields
            if not name or not surname or not email or not password:
                return JsonResponse({'status': 'error', 'message_sk': 'Prosím vyplňte všetky povinné polia.', 'message_en': 'Please fill in all required fields.'}, status=400)

            # Validate email format
            email_pattern = r'^[^\s@]+@[^\s@]+\.[^\s@]+$'
            if not re.match(email_pattern, email):
                return JsonResponse({'status': 'error', 'message_sk': 'Neplatný formát e-mailu.', 'message_en': 'Invalid e-mail format.'}, status=400)

            # The database refuses longer values
            if len(email) > 254:
                return JsonResponse({'status': 'error', 'message_sk': 'E-mail je príliš dlhý.', 'message_en': 'The e-mail is too long.'}, status=400)
            if len(name) > 30 or len(surname) > 30:
                return JsonResponse({'status': 'error', 'message_sk': 'Meno a priezvisko môžu mať najviac 30 znakov.', 'message_en': 'First name and surname can have at most 30 characters each.'}, status=400)
            if len(phone_number) > 30:
                return JsonResponse({'status': 'error', 'message_sk': 'Telefónne číslo je príliš dlhé.', 'message_en': 'Phone number is too long.'}, status=400)

            if not json_data.get('consent'):
                return JsonResponse({'status': 'error', 'message_sk': 'Pre registráciu je potrebný súhlas s podmienkami a spracovaním osobných údajov.', 'message_en': 'Please accept the terms and privacy policy to register.'}, status=400)

            # Validate password length
            if len(password) < 8:
                return JsonResponse({'status': 'error', 'message_sk': 'Heslo musí obsahovať aspoň 8 znakov.', 'message_en': 'Password must contain at least 8 characters.'}, status=400)

            # Check if the user already exists
            if accounts_with(email):
                return _email_taken()

            try:
                with transaction.atomic():
                    user = CustomUser.objects.create(
                        name=name,
                        surname=surname,
                        username=email[:30],  # not used for signing in, the column has 30 characters
                        email=email,
                        password=make_password(password),
                        phone_number=phone_number,
                    )
            except IntegrityError:  # registered at the same moment, or an address the database takes for the same
                return _email_taken()

            login(request, user)
            log_change(request, 'create', 'account', f'Nová registrácia: {name} {surname} ({email})', obj=user)
            return JsonResponse({'status': 'success', 'message_sk': 'Registrácia úspešná.', 'message_en': 'Registration successful.'})

        except Exception as e:
            import logging
            logging.getLogger(__name__).error('Registration failed: %s', e)
            return JsonResponse({'status': 'error', 'message_sk': 'Registrácia zlyhala. Skúste to prosím znova.', 'message_en': 'Registration failed. Please try again.'}, status=500)

    return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'}, status=405)


def delete_saved_person(request):
    activate(request.session.get('django_language', 'sk'))
    if not request.user.is_authenticated or not request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Prístup zamietnutý.', 'message_en': 'Access denied.'}, status=403)
    if request.method == 'DELETE':
        try:
            json_data = json.loads(request.body.decode('utf-8'))
            person = AlreadyMadeReservation.objects.filter(id=int(json_data['id'])).first()
            if person:
                log_change(request, 'delete', 'client', f'Odstránený uložený klient: {person.name_surname}', obj=person)
                person.delete()
        except (ValueError, KeyError, TypeError):
            return JsonResponse({'status': 'error', 'message_sk': 'Neplatný formát dát.', 'message_en': 'Invalid data format.'}, status=400)
        return JsonResponse({'status': 'success'})
    return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'})


def delete_account(request):
    """GDPR: a regular user can delete their own account. Reservation history is
    kept (needed for the salon's records) but detached from the account."""
    from viewer.models import Reservation
    if not request.user.is_authenticated:
        return JsonResponse({'status': 'error', 'message_sk': 'Nie ste prihlásený.', 'message_en': 'You are not signed in.'}, status=401)
    if request.method != 'POST':
        return JsonResponse({'status': 'error', 'message_sk': 'Nesprávna metóda.', 'message_en': 'Invalid method.'}, status=405)
    if request.user.is_superuser:
        return JsonResponse({'status': 'error', 'message_sk': 'Administrátorský účet nie je možné zrušiť týmto spôsobom.',
                             'message_en': 'Admin accounts cannot be deleted this way.'}, status=400)
    try:
        json_data = json.loads(request.body.decode('utf-8') or '{}')
    except (json.JSONDecodeError, ValueError):
        json_data = {}
    user = request.user
    if not user.check_password(json_data.get('password', '')):
        return JsonResponse({'status': 'error', 'message_sk': 'Nesprávne heslo.', 'message_en': 'Incorrect password.'}, status=400)
    Reservation.objects.filter(user=user).update(user=None)
    log_change(request, 'delete', 'account', f'Klient zrušil svoj účet: {user.email}', obj=user)
    language = request.session.get('django_language')
    django_logout(request)
    if language:
        request.session['django_language'] = language
    user.delete()
    return JsonResponse({'status': 'success', 'message_sk': 'Účet bol zrušený.', 'message_en': 'Your account was deleted.'})

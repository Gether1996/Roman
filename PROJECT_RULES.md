# PROJECT RULES — Masáže Vlčince

## 1. What This Project Is

A **massage booking web application** for a massage salon called "Masáže Vlčince" (masazevlcince.sk). It serves two masseurs — **Roman** and **Evka** — and allows clients to browse services, book appointments, leave reviews, and manage their profile. Admins manage reservations, schedules, and availability through a protected admin UI.

---

## 2. Tech Stack

| Layer | Technology |
|---|---|
| Backend | Django 4.2, Python 3.10 |
| Database | MySQL (via `mysql-connector-django`), hosted at `mail.314.sk` |
| Frontend | Vue 3 + Vue Router + Vue I18n without a build (`static/vue`), Bootstrap 5 (CSS only), FullCalendar 6.1.9 |
| Static files | WhiteNoise (`CompressedManifestStaticFilesStorage`) |
| Email | SMTP via `mail.314.sk`, port 587 (TLS) |
| Deployment | Docker + Docker Compose, Nginx in front (port 9000 → 8000) |
| i18n | Django `gettext`, `.po`/`.mo` files in `locale/en/LC_MESSAGES/` |
| Config | `config.ini` (runtime worker schedule config, NOT in settings.py) |

---

## 3. Project Structure

```
Roman/                   ← Django project package (settings, urls, wsgi, asgi)
  backend_funcs/         ← All API logic split by concern:
    emails.py            ← E-mails about a reservation (all kinds, one function)
    clients.py           ← Saved clients offered to the admin (contacts, last and next visit)
    general.py           ← Language switching, reviews (add/delete)
    reservation.py       ← Slot checking, booking, approval, cancellation
    claim_reservations.py ← Link that attaches older reservations to the client's account
    settings_view.py     ← Admin schedule config, turned-off days
    users.py             ← Login, logout, registration, delete saved person
viewer/                  ← Main app: models, views (page renders), templates, context processors
accounts/                ← Custom user model
locale/en/               ← English translations (.po/.mo)
static/                  ← CSS, JS, FontAwesome, images
```

**Views** (page rendering) live in `viewer/views.py`.  
**API endpoints** (JSON) live in `Roman/backend_funcs/`.  
**URL routing** is all in `Roman/urls.py` — there is only one urls.py for the whole project.

---

## 4. Apps

### `viewer` — core app
- Contains all models, page views, templates, context processors.
- Template directory: `viewer/templates/` (registered via `APP_DIRS = True`).

### `accounts` — authentication app
- Custom user model: `accounts.CustomUser` (extends `AbstractUser`).
- Login field is **email** (not username). Username field exists but is not unique.
- `AUTH_USER_MODEL = 'accounts.CustomUser'`
- Fields: `email` (unique), `name`, `surname`, `phone_number`, `username` (not unique; registration stores the first 30 characters of the e-mail, never look users up by it).

---

## 5. Models

### `Reservation`
The core model. Key fields:
- `massage_name` — type of massage (e.g., "Klasická masáž")
- `user` — FK to CustomUser: the signed-in client who booked, the admin for bookings made in the salon, empty for a guest. **Only this field decides whose
  the reservation is**, never the e-mail. `on_delete=CASCADE`, so an account is deleted only through `CustomUser.delete()`, which detaches the reservations first
- `name_surname`, `email`, `phone_number` — contact info
- `datetime_from`, `datetime_to` — naive datetimes (**NO timezone**)
- `active` — `True` = confirmed/approved; `False` = cancelled
- `worker` — `"Roman"` or `"Evka"` (exact casing)
- `status` — text: `"Čaká sa schválenie"`, `"Schválená"`, `"Zrušená zákazníkom"`, etc.
- `created_at`, `updated_at` — naive datetimes set via `datetime.now()`
- `special_request` — note from client
- `personal_note` — internal admin note; never in an e-mail, on a public page or in the client's API
- `cancellation_reason` — reason or message of the side that cancelled; the other side sees it (e-mail, profile)

Color coding: `get_color()` — cancelled = `#8B0000`; Evka = `#ff1493`; Roman = `#007bff`.

### `TurnedOffDay`
Represents a day or time range when a worker is unavailable.
- `worker`, `date`, `whole_day` (bool), `time_from`, `time_to`
- Can be a partial block (specific hours) or full-day block.
- Range creation: admin passes `date_from`/`date_to` → a row per day is created. What is there exactly the same is not added again; older duplicates and overlaps stay in the data, the overview only marks them.
- `POST /add_turned_off_day/` (`workers`, `check_reservations`): with the check nothing is saved while there are reservations in that time, they come back as 409 `HAS_RESERVATIONS`. Nothing is ever cancelled by itself.
- `DELETE /delete_turned_off_days/` (`ids`): one transaction, a missing row does not matter, returns `deleted`, `missing` and `undo` = signed description of what was deleted (24 h).
  `POST /restore_turned_off_days/` puts back exactly that and only up to the number that was there, so a second tap doubles nothing. Both are in the history.

### `AlreadyMadeReservation`
Saved clients the admin picks from when creating a reservation.
- `name_surname` (unique), `email`, `phone_number`
- A public booking only adds a new name (`get_or_create`) and never changes a saved contact: the form is public, so anybody can use the name of a known client.
  Only the admin's booking, his edit of a reservation (both `remember_client()` in `clients.py`) or `/sprava/klienti` changes it.
- `remember_client()` changes a saved contact only when the phone or e-mail is the same, or when nothing is saved yet; an empty field never erases a known one.
  Otherwise it is somebody else of the same name: the saved one stays and the other is offered from the reservation.

### `Review`
Client reviews per worker.
- `name_surname`, `worker` (stored lowercase: `"roman"` / `"evka"`), `message`, `stars` (1–5 int), `created_at`

### `GalleryPhoto` / `VoucherPhoto`
Photos stored via `ImageField(upload_to='static/images/')`.

---

## 6. No Timezone — Critical Rule

```python
USE_TZ = False
TIME_ZONE = 'UTC'
```

**All datetimes are naive.** Never use `timezone.now()` — always use `datetime.now()`. Never introduce `aware` datetimes. All `DateTimeField` comparisons, slot checking, and reservation creation use naive `datetime` objects.

---

## 7. Internationalization (i18n) — SK / EN

- **Default language: Slovak (`sk`)**.
- **English** is the only additional language.
- Language is stored in the session: `request.session['django_language']`.
- The language is the same everywhere: the Vue app (`store.language`), the page behind the link in the salon's e-mail, errors and 404 (`page_language()` in `viewer/views.py`).
  It stays after signing in and out. The first visit is Slovak. `/sprava/` is only in Slovak, also `<html lang>`.
- The language switch endpoint is `POST /switch_language/<language_code>/`. Everything on the screen changes at once without a reload, so texts of errors and results are
  stored as keys (or functions) and translated when shown, never as a finished text.

Where the texts are:
- **Vue:** every text of the public web and the everyday admin pages (also `aria-label`, `title`, `placeholder`, `alt`, tab titles) is in `static/vue/messages.js`, the same keys in both languages.
  No `locale === 'en' ? … : …` in views. A sentence with links uses `<i18n-t>` (see `consent.*`). Text written by the salon goes through `tr()`: without English it shows the Slovak one.
- **Server:** every answer to a person has `message_sk` and `message_en`, no single `message`. `admin_api.py` has only `message_sk`. `localizedBackendMessage()` picks one, or the given fallback.
- **Templates outside Vue:** `{% load bilingual %}` and `{% say 'Slovensky' 'English' %}` by `lang` in the context. The old `{% trans %}` / `django.po` pages are not used any more.
- E-mails to clients are Slovak with an English summary (section 11).

Dates and numbers have one place, `static/vue/utils/dates.js`: `longDate` "štvrtok 14. 1. 2027" / "Thursday 14 January 2027", `plainDate` "14. 1. 2027" / "14 Jan 2027", `shortDate`, `dateTime`,
`formatPeriod` "st 10. – pi 12. 2. 2027" / "Wed 10 – Fri 12 Feb 2027". The day goes before the month, the time has 24 hours. Do not use `toLocaleDateString('en')`, it is American.
Numbers of things use `pluralForm()` (1 deň, 2 dni, 5 dní).

Stored values stay Slovak whatever the language: `Reservation.status` and `massage_name` are compared as keys. Only the shown text is translated: the status by the list `STATUSES` in
`AllReservationsView.js`, the massage by `massageName()` / `storedMassage()` in `store.js` (the English name from the price list). Searching for "massage" sends the stored names (`type` more than once).

`LanguageTests` fails on a missing pair, a used key that does not exist, a Slovak text outside the dictionary and an answer without both languages.

---

## 8. Authentication & Roles

- Login is by **email + password** (not username).
- Login endpoint: `POST /login_api/` → JSON response.
- Letter case of the e-mail does not matter for signing in and for a duplicate in the registration (`find_account`, `accounts_with` in `users.py`): the exact address always wins,
  otherwise the only account that differs just in case; when there are more, nobody is signed in. Similar letters (`á` = `a` in MySQL) are never equal. Stored addresses are not changed.
- Refusals the form shows at the field have `error_code`: `EMAIL_EXISTS`, `NO_ACCOUNT`, `WRONG_PASSWORD` (a blocked account too, it is never signed in).
- The window (`AuthModal.js`) keeps the typed e-mail when it moves between login, registration and forgotten password, only in memory: never in the address or in the storage. Passwords are always dropped.
- A password is typed once and can be shown (`FormField` with `type="password"`: button with `aria-pressed`, hidden again when the form is sent). Keep `autocomplete` `current-password` / `new-password`.
- Name, surname and phone stay required in the registration: the salon needs them for a reservation, they are filled in from the account and the profile cannot change them.
- Logout: `GET /logout/` → redirects to homepage, the language of the visitor stays.
- `LOGIN_URL = '/admin/login/'` (Django default admin login).
- Forgotten password (`Roman/backend_funcs/password_reset.py`): `POST /api/password-reset/` e-mails a link to `/nove-heslo/`, the page checks it with
  `POST /api/password-reset/check/` and saves with `POST /api/password-reset/confirm/`. Django's own tokens, one use, `PASSWORD_RESET_TIMEOUT` = 1 hour.
  Rules: the link is built only from `SITE_URL`; the token stays after `#` (never in a path or query, so never in access logs or Referer) and is never logged;
  the answer (text, status, time) must not reveal whether the account exists; changing the password ends all sessions of the account.
  Requests are limited to 3 per address in 30 minutes; the counter is in the memory of each gunicorn process, so the limit is approximate.
- **The e-mail of an account is not verified** (anybody can register any address), so an equal e-mail never gives access to data. The profile and the cancellation
  go only by `Reservation.user`. A booking the admin makes for a client is never attached to the client's account by itself.
- Older reservations (made as a guest or by phone) are attached by `Roman/backend_funcs/claim_reservations.py`: `POST /api/my-reservations/link/` e-mails a link to
  the address of the signed-in account (`/profile/#pripojit=<token>`), the page attaches after a click with `POST /api/my-reservations/attach/`.
  Rules: opening the link changes nothing; the token is signed for the account and its present address, valid for 1 hour, stays after `#` and is never logged;
  it works only while that account is signed in; only reservations with the same address (letter case aside) without `user` or with a superuser are attached, never
  the ones of another account; before that nothing tells whether there are any, the offer and the answer are the same for everybody. Limit: 3 per address in 30 minutes.
- Two roles:
  - **Regular user** — can view their profile and cancel their own reservations.
  - **Superuser (admin)** — can access `settings_view`, `all_reservations`, `calendar_view_admin`; can create reservations directly (auto-approved); can approve/reject/delete reservations; can manage turned-off days and schedule.
- Pages that require auth check `request.user.is_authenticated` then `request.user.is_superuser`, rendering `error.html` by `error_page()` in the language of the visitor on failure.

---

## 9. Reservation Workflow

### Guest/User booking flow (`static/vue/views/ReservationView.js`, 3 steps, one on the screen at a time):
1. **Massage** – the client picks the therapist and then the service (name, price, duration come from the content section `services`).
2. **Day and time** (`?krok=2`) – free days via `GET /check_available_slots_ahead/<worker>/`; the nearest day with room for the
   whole service is selected automatically and its times come from `POST /check_available_slots/`. Only starts where the whole
   service fits are shown: start `T` fits duration `D` when all of `T, T+15 … T+(D−30)` are in `available_slots`
   (`static/vue/utils/booking.js`, kept in sync with `POST /check_available_durations/<worker>/` by a test).
   Days are tinted, times are white cards like the massages, the chosen one is always solid green. From 1024 px the calendar with the summary is on the left
   and the whole day on the right. On smaller screens the page moves to the times after a day is chosen, only when they are not visible; never when the step opens.
3. **Details** (`?krok=3`) – name, email, phone, optional note and consent, with a summary instead of a confirmation dialog.
   Required fields have no asterisk (`aria-required` stays), the optional ones say "(nepovinné)". Right before the button the client reads which e-mails will come;
   keep that text (`reservation.emailPromise`, `booking.success_message`) in line with section 11.
   The client's phone needs at least 9 digits (checked only in the form; the admin is not limited).
   The button is in the bottom bar only up to 767 px, otherwise right under the form (at most 40rem wide).
4. `POST /create_reservation/` creates the reservation with `active=False`, `status="Čaká sa schválenie"`.
   On `409 TIME_SLOT_TAKEN` the client returns to step 2 on the same day with fresh times; the filled details stay.
5. Email notification is sent to the salon (`MAIN_EMAIL = 'salonaminask@gmail.com'`) with an approve link, and an e-mail to the client that the reservation was received and waits.
6. The confirmation screen (`?krok=hotovo`) replaces step 3; the choices are cleared, so Back cannot send the booking again.
   It never promises an e-mail that did not go out (`client_email` of the answer: `failed`, `limited`).
   It survives a reload in the same tab (`booking_sent` in `sessionStorage`: therapist, massage, day, time and `client_email`, never the name, email or phone) and
   is forgotten when a new reservation starts or the account changes.

The step is in the address, personal data never. The summary shows only what is already chosen. The footer is hidden in steps 2 and 3, the cookie notice is not.

The button under a therapist on the homepage opens step 1 with that therapist chosen (an older choice is dropped); with online booking off (`canBook` in `store.js`) a phone is shown instead.

The choices (therapist, massage, day, time) survive a reload in `sessionStorage` (`static/vue/utils/bookingChoice.js`): only what is
still offered is restored and the time is checked again (taken → step 2). Never store the name, email, phone or note there.
Cleared after sending and after signing out.

### Admin booking flow:
1. Admin uses the same page (today and a longer calendar, saved clients, no consent, email and phone optional) or "Nová rezervácia" in `/sprava/`.
   Reservation is created with `active=True`, `status="Schválená"`.
2. Confirmation email is sent directly to the client.

Both places choose the client with `static/vue/components/ClientPicker.js` (search and state in `utils/clients.js`):
- The client comes first, in `/reservation/` it may be skipped and chosen in step 3. "Rovnako ako naposledy" fills in the therapist and the service of the last visit, only while
  both are still offered; nothing changes without a click. A known client takes at most 5 taps after opening the page.
- Search by name, phone and e-mail: words in any order, without diacritics; `+421 900…` = `0900…`. Matches are marked as text, never as HTML.
- The list is `user_options` of `GET /api/reservation-bootstrap/` (`client_options()`, always 2 queries), empty for everybody except a superuser. A reservation under a saved name
  with another e-mail or phone is offered as a separate person, so two people of the same name can be told apart.
- "+ Nový klient" is always in sight: beside or under the search, and at the bottom of the open list, also while the list loads or when it failed. It opens the three fields (in `/reservation/` also in step 1) with what was
  typed in the search; "Hľadať klienta" goes back and nothing typed is lost. Only the name is required from the admin.
- Sending without a chosen client never sends (`requireClient()`): found clients are shown, an unknown one opens as a new client to check and only another press saves him. Saved people with the same phone or e-mail
  or nearly the same name are offered under the fields (`SimilarClients`), so that nobody is saved twice.
- Never put the name, phone or e-mail in the address or in the storage of the browser.
- `/sprava/` offers only the starts where the whole service fits; when today is full and nobody has chosen a day, it moves to the nearest free one. Any other time can be still typed.

### Next appointment, notes and "Neprišiel" (superuser only):
- "Ďalší termín" (approved or past, not cancelled) opens "Nová rezervácia" as `/sprava/rezervacie/nova?po=<id>`. **Only the number is in the address**, the client, therapist and service come from
  `GET /api/admin/reservations/<id>/` (`client`, `notes`, `history`). The weeks are in `utils/nextVisit.js`: 1 to 4 from the visit, 2 chosen, never the past; an older visit counts from the last such day.
  The same time is chosen when it is free, otherwise the window says so and shows the free ones; it never moves to another day by itself. From an open detail it is 2 taps, keep it at most 3.
  `/all_reservations/` and the calendar on the website only link there, the window exists once.
- `client.saved` = the saved contact says something else; the admin decides, nothing is replaced by itself.
- "Z minulých návštev" (`past_notes()`): the last 3 visits with a note, from reservations of the same phone or e-mail (a name alone only when neither has a contact); another name on it is shown.
- **Notes may be about health**: never in an address, a log, the change history of "Neprišiel", an e-mail or an answer for anybody but a superuser (tests `ClientKnowledgeTests`).
- "Neprišiel" = `POST /api/admin/reservations/<id>/no-show/` (`value` true / false): only the word at the start of `personal_note`, the rest stays, the state does not change, no e-mail, no migration.
  Only for an approved one that has started (409); over 200 characters → 400 `NOTE_TOO_LONG`, nothing is cut.

### What is over
- No approving, cancelling or sending again in `/all_reservations/`, the detail and both calendars. A wrong state is corrected in the detail ("Stav nie je správny?").
- `email_client()` sends nothing to a client about a past term and returns `past`, whichever way it was changed.

### Approval:
- Via email link: `/approve_reservation_mail/<id>/?t=<signed token>` (no auth required — link-based), page `approved_reservation.html`.
  **Opening it (GET, HEAD) changes nothing**, mail scanners open links too; only the button (POST with the CSRF token) approves, and the page never sends the form by itself.
  The server checks the token (90 days) again on POST. An old link without a token works only for reservations without `consent_at`; without a valid token or a signed-in
  admin the page shows no name, phone, e-mail or note. Always the present time of the reservation, a past one is said and may still be approved.
  The approval is one conditional `UPDATE`, so a double click sends one e-mail and a cancellation made meanwhile stays.
- The address of that page has the token in it: never cached, `Referrer-Policy: no-referrer`. Only while the page has the form it is `same-origin`,
  because with `no-referrer` browsers send `Origin: null` and the CSRF check refuses the form.
- Via admin UI: `POST /approve_reservation/` (superuser only).
- Every place approves through `approve_waiting()` (`reservation.py`): one conditional `UPDATE`, only what still waits. Approving again from an old list sends nothing
  (`409 ALREADY_APPROVED`), the page says so calmly and loads the list again.
- On approval: `active=True`, `status="Schválená"`, confirmation email sent to client. Every place then says the truth about it (`client_email`, section 11):
  sent / failed (phone and "send it again") / the client has no e-mail.
- A cancelled reservation is never approved (`409 ALREADY_CANCELLED`): its time may be taken again.

### Cancellation:
- Client cancels: `DELETE /deactivate_reservation/` — `active=False`, `status="Zrušená zákazníkom"`, notification email to salon. The `reason` is optional.
  The profile offers it for approved and waiting reservations. Only an own one (`Reservation.user`, 403), not past (400) and not cancelled yet (409).
- Admin cancels: `DELETE /deactivate_reservation_by_admin/` — `note` is the message for the client, stored in `cancellation_reason` (over 254 characters → 400, never cut),
  `personal_note` stays untouched, email to client, the answer has `client_email`. Already cancelled → 409.
- `POST /resend_confirmation/` works only for an approved reservation (409 `NOT_APPROVED`), the e-mail says "confirmed".
- Admin deletes entirely: `DELETE /delete_reservation/`.

### Slot logic:
- Time slots are offered in 15-minute increments.
- Minimum reservation: 30 minutes.
- Admin sees 180 days ahead; regular users see only `days_ahead` from config.
- Available slots are filtered by: worker schedule (from `config.ini`), `TurnedOffDay`
  entries, and existing slot-blocking reservations.

#### Booking business rules (enforced in `Roman/backend_funcs/reservation.py`)
These three rules are enforced **consistently** in both the availability endpoints
(`check_available_slots`, `check_available_slots_ahead`, `check_available_durations`)
and the write-time conflict check in `create_reservation`. Keep them in sync.

1. **Shared workspace (cross-worker).** Roman and Evka work in the **same room** —
   only **one client at a time**. A reservation for **either** therapist blocks the
   slot for **both**. Therefore the reservation queries that compute availability and
   conflicts are intentionally **NOT** filtered by worker (see
   `slot_blocking_reservations()` — do not add a `worker=` filter to it).
   *Working hours and `TurnedOffDay` stay per-worker* (each has their own schedule /
   days off), only the room occupancy is shared.

2. **15-minute break between reservations.** After a booking ends there must be a
   15-min gap before the next one may start — e.g. a `16:00–16:45` booking means the
   next reservation can start at **17:00** (16:45 is blocked). Defined once as the
   constant `BREAK_BETWEEN_RESERVATIONS = timedelta(minutes=15)`.

3. **Immediate blocking until cancelled.** A slot is taken the moment a reservation is
   created — **pending** ("Čaká sa schválenie") reservations block just like approved
   ones. A slot is freed **only** when the reservation is cancelled
   (`status` in `CANCELLED_STATUSES = ('Zrušená zákazníkom', 'Zrušená Masérom')`).
   `slot_blocking_reservations()` = all reservations `.exclude(status__in=CANCELLED_STATUSES)`.

Cancelled reservations are also excluded from the admin calendar (freed slot), and are
shown with the grey "cancelled" badge (both customer- and therapist-cancelled).

---

## 10. Schedule Configuration (database, formerly `config.ini`)

Worker schedules and booking rules are stored in the database table `viewer.ConfigEntry`
(section / key / value – the same structure `config.ini` had). `Roman/backend_funcs/system_config.py`
exposes them as a normal `configparser.ConfigParser` (`load_config()` /
`save_config(config, before)`), so the booking logic reads them exactly as before. `before` = `config_dict()` from the start of the
request: only what has changed is written, so Roman and Evka saving at the same moment do not undo each other.

`config.ini` is only an **import source**: `python manage.py import_config_ini` copies it into the DB once
(runs automatically in `entrypoint.sh` and is skipped when the DB already has settings; `--force` overwrites,
`--show` prints the current values). Reason: the container used to write admin changes into `/app/config.ini`,
which was lost on every `docker compose up --build`.

Config sections:
- `[settings]` — `reservations_per_page`
- `[settings-roman]` — `days_ahead`, `working_days`, `monday_starting_hour` … `sunday_ending_hour`
- `[settings-evka]` — same structure

Working days stored as a string list, e.g. `['Monday', 'Tuesday', 'Friday']`. These English names are data, never a text on the screen; an unknown one is refused (400 `INVALID_DAYS`).  
Hours stored as `HH:MM` strings.

**Rule:** Never hardcode schedule times. Always read them via `system_config` (DB). The admin changes them in `/sprava/rozvrh` (`POST /save_settings/`).

---

## 11. Email System

- SMTP via `mail.314.sk:587` (TLS), sender: `masazevlcince@masazevlcince.sk`.
- Every e-mail about a reservation goes through `send_reservation_email(kind, reservation)` in `Roman/backend_funcs/emails.py`. The kinds and their texts are in `KINDS`;
  a new kind needs only its texts there and that one call.
- Templates: `email_client.html/.txt` and `email_salon.html/.txt` in the common frame `email_base.html` (also used by `password_reset_email.html`), parts `email_term.html`,
  `email_button.html`, `email_phones.html/.txt`. The HTML and the text part always say the same.
- Client: the whole e-mail in Slovak, then one English paragraph (the language of the client is not stored). Salon: Slovak only.
- Order: what happened, when (the biggest text, with the day of the week), what and with whom, where, one button, phone. The subject says when, for the salon also who.
- Look: every e-mail has the same frame, header, button, spacing and footer from `email_base.html` in the colours of the website; kinds differ only by texts and one word in the header
  (cancelled ones have it grey like on the web). One column up to 560 px from simple tables with inline styles. The fonts of the web are only named, with Georgia/Arial as a fallback;
  nothing is downloaded, no images, gradients or emoji. Text at least 16 px, small print 13 px, contrast at least 4.5 : 1.
- Phones, address, map and e-mail come from the content section `contact`, never hardcode them.
- Text from people is escaped in HTML, one line in the subject (name at most 40 characters); links are only http(s), tel and mailto. The internal note never gets in.
- A failure of a template or of the sending never breaks saving, approving or cancelling: only the kind, the reservation id and the type of the error are logged, never the content or the signed link.
- When somebody has to know how it ended, use `email_client(kind, reservation)`: `sent`, `failed`, `none` (no address) or `past` (the term is over, nothing was sent). `create_reservation`, `approve_reservation`, `deactivate_reservation_by_admin`
  and `/api/admin/reservations/<id>/update/` (empty when nobody asked for an e-mail) return it as `client_email`; never tell anybody an e-mail was sent without it.
- `received` goes to one address (letter case aside) at most 5 times in 24 hours, counted from `Reservation.created_at` without the admin's bookings (`limited`).
  The limit never stops the reservation, the e-mail for the salon or a confirmation, and the client sees no error.
- Emails sent in these situations:
  - **New user reservation** (`new`) → to salon admin, with `.ics`. Its button only opens the page with the second step (section 9).
  - **New user reservation** (`received`) → to the client: received, still waits for confirmation. No calendar link or `.ics` (the time is not certain) and nothing typed
    into the form (name, phone, note), because the form is public and the address is not verified. It must not look like the confirmation.
  - **Admin creates reservation**, **reservation approved**, **confirmation sent again** (`confirmed`) → to client (if email provided), with `.ics`.
  - **Admin changes the time or therapist** and asks to notify (`changed`) → to client with the previous time, with `.ics`; says when the reservation still waits for approval.
  - **Admin cancels** (`cancelled`) → to client (with the message from the salon).
  - **Client cancels** (`cancelled_by_client`) → to salon admin (with the reason).
  - **Forgotten password** → to the account's address (`password_reset_email.html` + `.txt`, sent in a background thread).
  - **Older reservations** → to the account's address (`claim_reservations_email.html` + `.txt`); a failure is told to the client, it reveals nothing.
    Both account e-mails share `email_footer_account.html`.

---

## 12. Frontend Rules

- **Bootstrap 5** only as CSS, its scripts are not in the project. No jQuery and no SweetAlert either, a test guards it.
- **Every window is ours**, one look for the web (`skin="web"`) and one for `/sprava/` (`panel`):
  - A question or a result from code: `await ask({ title, lines, field, options, run, confirm, tone })` and `tell({ title, lines })` from `static/vue/utils/ask.js`; in Správa `confirmDialog()` and `promptDialog()` from `admin/ui.js`, which use it.
    A window with its own content is `ConfirmDialog.js`, a big form or detail in Správa `AModal`. All take the keyboard, focus and the still page from `useDialog()` in `utils/dialog.js`.
  - What the answer sends goes into `run` / `save`, so it leaves from the open window: a double tap sends it once, sending is visible, after a failure the window stays with the typed text. A final refusal (404, 409) closes it and is thrown to the caller.
  - Windows may lie over each other: only the top one takes Esc and Tab, focus returns to what opened it. Their height is the part of the screen above the keyboard (`--view-top`, `--view-height`), the buttons stick to their bottom.
  - Texts are given as text, never as HTML. A dangerous action is `tone: 'danger'` / `danger: true`, the same soft red everywhere. Deleting always asks. `AModal` with `dirty` asks before it throws away what was typed.
- **Done without a question** = a short message: `store.notify(text)` on the web, `toast()` in Správa. It may not cover the buttons of a window, a selection bar or a bar at the bottom: in Správa it is under the top bar, in an open `AModal` it is a part of it above its buttons.
  What needs a call to the client (the e-mail did not leave, he has none) is a window with his phone and stays until it is closed.
- **Overviews** (list with filters, sorting, pages and a selection) use `useListing()` from `static/vue/utils/listing.js` and draw it with `static/vue/components/DataList.js` (`skin` `web` / `panel`); do not write another copy.
  Filters, sorting and the page are in the address, the selection only in memory. Tools appear only when they help: pages from the second page, filters from 7 rows. A narrow list (container query) becomes cards with one "Zoradiť".
  What a filter hides is deleted only when the question before says so. Texts are in the `list.*` section. A list paged on the server can give `DataList` the same object.
- Colours of `.btn` variants are set once in `vue-app.css` through `--btn-text`, `--btn-line` and Bootstrap's `--bs-btn-*-bg`; do not add `:hover` colours per page.
- Headings of the public web follow one rule in `vue-app.css`: `h1` and `h2` Cormorant Garamond, `h3` Plus Jakarta Sans 700. Components set only the size.
- On the homepage a solid button (`btn-primary-strong`) always means booking, other actions are `btn-secondary-soft`. Techniques and contact share the `.tile` component: rows in one panel on a phone, cards from 641 px.
- **FullCalendar 6.1.9** for the admin calendar views (the booking page has its own small day grid). Only those two pages load it, through `loadFullCalendar()` in `static/vue/utils/assets.js`; the styles of `/sprava/` load with its layout. Do not add them back to `vue_app.html`.
- Fonts are our own files in `static/fonts/` (Plus Jakarta Sans, Cormorant Garamond; latin + latin-ext, OFL), nothing comes from Google.
- Images: logo `mandala-logo.webp`, homepage background `mandala-bg.webp`; the big `mandala.png` is only for `og:image`. Built-in therapist photos are at most 1200 px, the `-mini` ones 200 px. Homepage on a first visit stays under 2 MB.
- The registration must fit without scrolling on 1280×800 and 1024×768. The scrollbar of a long `.modal-card` stays between its round corners (set once in `vue-app.css`).
- `v-reveal` (fade-in) only below the first screen: never on the hero, the promo banner or the therapist cards.
- **FontAwesome** (self-hosted) for icons.
- Pages outside the Vue app (`approved_reservation.html`, `error.html`, 404, 500) extend `page_base.html`: the look of the web and the e-mails, own styles inside,
  no scripts, icons, session or database, so it can be rendered without a request (`lang` = `sk`/`en`).
  500 (`server_error` in `viewer/views.py`) must work without the database: when the session cannot be read either, it says it in both languages. The code stays 500.
- **Nothing may be empty when something fails.**
  - Before the app starts, `vue_app.html` shows the logo and "Načítavam…" (after 0.3 s, so a usual load does not flash) and after 10 s, a failed script or failed data the message with the phones and "Skúsiť znova".
    It is inline (`siteBoot`), it needs no file of ours except the logo. `main.js` mounts the app only when the data and the first page are here; trying again does not reload the page unless a script is missing.
    `/api/bootstrap/` is preloaded in the head; the logo there has the same address as in the menu. Both keep the homepage as fast as without the loading state.
  - A list, dashboard or calendar whose data did not come shows `LoadFailed.js` (`skin` `web` / `panel`, event `retry`) INSTEAD of the rows, numbers and "nothing here" texts. On 401/403 call `store.checkAccess(error)`, it offers the sign-in.
  - A page whose file did not come: `router.onError` in `main.js` says it and the visitor stays where he is with everything filled in.
  - `fetchJSON` gives up reading after 20 s, never sending: it may have been done.
  - A window with a text (internal note) stays open with it until it is saved; what is too long is refused with the number of characters, never cut (400 `NOTE_TOO_LONG`).
- All API calls from JS use `fetchJSON` (`utils/api.js`) or `api` (`admin/ui.js`), both add the CSRF token.
- Our JS is in `static/vue/`, `static/scripts/` holds only libraries (Vue, router, i18n, FullCalendar).
- Languages, dates and plurals: section 7.
- Dates formatted as `DD.MM.YYYY` in the UI. API sends/receives dates as `YYYY-MM-DD`.
- Time formatted as `HH:MM` throughout.

---

## 13. API Design Conventions

- All API endpoints return `JsonResponse`.
- Standard success response: `{'status': 'success', ...}`
- Standard error response: `{'status': 'error', 'error_code': '...', 'message_sk': '...', 'message_en': '...'}`
- Error codes are SCREAMING_SNAKE_CASE strings (e.g., `MISSING_FIELD`, `TIME_SLOT_TAKEN`, `INVALID_DATE`).
- HTTP status codes are used properly: 200 success, 400 bad request, 405 method not allowed, 409 conflict, 500 server error.
- Every endpoint validates the HTTP method and returns 405 if wrong.
- Request bodies are JSON (parsed with `json.loads(request.body)`).
- **CSRF protection is active** — all POST/DELETE requests must include the CSRF token.

---

## 14. Workers

There are exactly **two workers**:
- `"Roman"` — Kapitalized exactly. Masseur (male).
- `"Evka"` — Kapitalized exactly. Masseuse (female).

Worker name is validated server-side on reservation creation (`valid_workers = ['Roman', 'Evka']`). Reviews store worker as lowercase (`"roman"` / `"evka"`).

---

## 15. Pages / Views

| URL | View | Auth |
|---|---|---|
| `/` | `homepage` | Public |
| `/reservation/` | `reservation` | Public |
| `/profile/` | `profile` (ProfileView.js) | Public, the list only after signing in |
| `/approve_reservation_mail/<id>/` | `approve_reservation_mail` | The signed link from the e-mail |
| `/nove-heslo/` | `vue_app` (NewPasswordView.js) | Public, needs the link from the e-mail |
| `/all_reservations/` | `all_reservations` | Superuser |
| `/settings_view/` | `settings` | Superuser |
| `/calendar_view_admin/` | `calendar_view_admin` | Superuser |

The profile shows the upcoming reservations from the nearest one, the past and cancelled ones below (5, then more on request). `GET /api/my-reservations/` sends no name,
phone or e-mail. "Rezervovať znova" opens step 1 with the same therapist and massage through `bookingChoice.js`, nothing goes to the address.

`/all_reservations/` opens with what is going to happen, from the nearest one; "Minulé" and "Všetky" are one tap away. The data come from `GET /get_all_reservations_data/`, everything is filtered and paged on the server:
- `when` = `upcoming` (not over yet, the cancelled ones only with a `status` filter), `past`, `all` (also when it is missing). A picked date switches to `all`, so that day is whole.
- `max_per_page` only shortens the pages: cards ask for 20, the table uses the setting of the admin (`reservations_per_page`).
- `waiting` = how many future reservations wait for approval and the last 3 that came, regardless of the filters. They are above the list, because the e-mail about a new reservation leads here.
- On a phone (up to 640 px) a card shows when, who, what and the phone, the rest is under "Viac"; a waiting one has "Schváliť" and "Zrušiť" right away. The name opens the detail in `/sprava/`,
  closing it returns where it was opened (`closeModal` in `ReservationsView.js`).
- In the table a row has at most 3 lines of notes, a click shows them whole.

`/settings_view/` and `/sprava/rozvrh` are the same thing in two looks: time off = `static/vue/components/TimeOff.js` (rows from `utils/timeOff.js`: days in a row of one therapist and extent are one row), working hours = `useSchedule()` in `utils/schedule.js`.
The nearest time off is on the first screen. "Uložiť" is after the fields and only for a change; leaving with unsaved hours asks. A change of time off never overwrites hours being edited.

Both admin calendars share `static/vue/utils/calendar.js` (`/calendar_view_admin/` has everything ahead and the last 60 days, `CALENDAR_PAST_DAYS` in `general.py`; `/sprava/kalendar` everything):
- `/api/admin-calendar/` sends with each event also the service, the wish of the client and the internal note (superadmin only), the window of the event shows them.
- `/api/admin-calendar/` sends `first_day`; for the days before it the page never says "Žiadna rezervácia" but that they are not here, with a link to `/all_reservations/?date=YYYY-MM-DD` (a day) or `?when=past`.
- What is over has the badge "Prebehla" and no approving or cancelling, only the contact and the detail.
- In the week the time and the therapist come first and the name after them; colour = therapist, amber = waiting with a stripe in the colour of the therapist.
- `eventContent` must return something for every view: FullCalendar shows an empty event for `undefined`.
- A phone (up to 719 px) has the buttons in one or two rows, the rest under "Farby" / "Filtre"; the free morning is folded, so the first reservation is at most 330 px from the top.
  The agenda starts today. An empty day offers the next reservation (`next` of `/api/admin/calendar/`).

---

## 16. Deployment

- **Docker**: `python:3.10` base image, Django runs via `manage.py runserver 0.0.0.0:8000`.
- **Docker Compose**: single `web` service, binds `127.0.0.1:9000:8000`, `restart: unless-stopped`.
- **gunicorn** (`entrypoint.sh`): `--workers 2 --threads 4`. Without threads two idle connections of a browser or one slow e-mail stopped the whole web. Up to 8 connections to the database at once.
- **Static files**: collected to `/app/staticfiles` during Docker build via `collectstatic --clear --noinput`.
- **WhiteNoise**: serves static files, uses `CompressedManifestStaticFilesStorage` for hashed filenames.
- **DEBUG = False** in production. `ALLOWED_HOSTS` includes `masazevlcince.sk`, `www.masazevlcince.sk`, `localhost`, `127.0.0.1`.
- **CSRF trusted origins** include both `https://masazevlcince.sk` and local dev URLs.
- Database is external MySQL (not containerized) — no local SQLite in production (`db.sqlite3` is dev artifact).

---

## 17. Security Rules

- `SECRET_KEY` is hardcoded in `settings.py` — **must be moved to an env variable before any public exposure**.
- Database password and email password are hardcoded — **same: move to environment variables**.
- `DEBUG = False` in production — correct.
- CSRF protection is enabled and enforced on all state-changing endpoints.
- Authentication is checked at the view level (not middleware-level decorators) — the pattern is `if not request.user.is_authenticated: return render(request, 'error.html', ...)`.
- Email validation uses a regex pattern on the server side for non-admin users.
- All model field lengths are validated against `max_length` constraints before database write.
- Reservation conflict check happens server-side (last-write-wins protection via 409 response).

---

## 18. Coding Conventions

- Backend modules are split by concern into `Roman/backend_funcs/` — keep this separation.
- Views in `viewer/views.py` only render pages; they do not contain API logic.
- Use `datetime.now()` everywhere — never `timezone.now()` (USE_TZ is False).
- Dates in Python: `date.strftime('%d.%m.%Y')` for display, `'%Y-%m-%d'` for API exchange, `'%H:%M'` for times.
- Texts shown to people are in both languages, section 7.
- API error messages always have both `message_sk` and `message_en`.
- Config values are always read from the DB via `load_config()` at the start of the function, a new parser every time.
- **Requests run in parallel** (gunicorn: 2 processes × 4 threads). Never keep anything that changes in a module-level variable: no parser, no language, no data of a request (tests `ParallelRequestsTests`).
  Between a check and a write another request may do the same: after storing, `create_reservation` looks once more for an earlier reservation of that time and gives up its own (409).
- `AlreadyMadeReservation` (keyed by `name_surname`): the admin uses `remember_client()`, a public booking `get_or_create` (section 5), never `update_or_create`.
- Reviews: `worker` field is stored **lowercase** (`"roman"` / `"evka"`); `Reservation.worker` is **capitalized** (`"Roman"` / `"Evka"`).

---

## 19. What NOT To Do

- Do **not** use `timezone.now()` or aware datetimes anywhere.
- Do **not** add a new `urls.py` in an app — all routes are in `Roman/urls.py`.
- Do **not** put API logic inside `viewer/views.py` — that file is for page views only.
- Do **not** read or write `config.ini` directly at runtime — use `system_config` (DB).
- Do **not** skip bilingual error messages on API endpoints.
- Do **not** make reservations outside the validated duration list `[30, 45, 60, 90, 120]`.
- Do **not** ignore the 15-minute buffer between reservations in slot calculations.
- Do **not** approve reservations without sending a confirmation email to the client.

---

## 20. Backend Stability Rule

**The backend is complete and working. Do not refactor it.**

- Do **not** restructure `Roman/backend_funcs/` modules.
- Do **not** rewrite existing views or API endpoints.
- Do **not** change existing model fields or add migrations unless a genuine new feature requires it.
- Do **not** add `djangorestframework` or replace `JsonResponse` with DRF serializers.
- Do **not** change slot calculation logic, buffer logic, or the duration validation list.
- Do **not** change when and to whom e-mails go (section 11) without the owner's decision; texts and look may be improved.
- New backend work is limited to **additive** changes only (new endpoints, new fields if a feature demands it).
- Any future frontend migration (e.g. Vue 3 — see `VUE_MIGRATION_PLAN.md`) must treat the backend as a stable, complete API layer.

---

## 21. Admin panel (/sprava/) and editable content

The superadmin panel is a Vue section of the SPA at **`/sprava/`** (Slovak only, dates `DD. MM. YYYY`,
all times are Slovak local time). It is meant for occasional changes (texts, prices, photos…) and is opened
via "Správa webu" in the user menu. Everyday work stays on the original simple pages inside the website
layout: `/all_reservations/`, `/calendar_view_admin/`, `/settings_view/` (static/vue/views/AllReservationsView.js,
CalendarAdminView.js, SettingsView.js) – the user menu links there, e-mails link to `/all_reservations/`.
`/all_reservations/` is a table above 1240 px and cards below (phones, tablets); a new column or action belongs to both.
Django admin (`/admin/`) is kept as "Pokročilá správa dát".

- The dashboard on a phone: what waits (whole name, "Schváliť" and "Zrušiť" with words), today, tomorrow, then the numbers.
- `/sprava/rezervacie` shows a line per reservation only when the card is wide enough for it with "Schváliť" (container query in `admin.css`, about 860 px), otherwise cards.
  Touch devices (`pointer: coarse`) get targets of at least 44 px, a mouse keeps the dense look.
- Frontend: `static/vue/admin/` (`AdminLayout.js`, `ui.js`, `components.js`, `useContent.js`, `views/*`),
  styles `static/css/admin.css` (+ `admin-catalog.css`, `admin-content.css`). Admin views are lazy-loaded.
- API: `Roman/backend_funcs/admin_api.py`, all under `/api/admin/…`, superuser only.
- **Editable content** (texts, prices/services, passes, therapists, techniques, banner + yearly seasonal
  campaigns, contact/company info, legal pages, cookie notice, UI label overrides) is stored per section in
  `viewer.SiteContent` (JSON text) and deep-merged over `DEFAULT_CONTENT` in
  `Roman/backend_funcs/content_defaults.py`. Defaults equal the original website, so a fresh deploy needs
  no admin action. Every save keeps a revision (`SiteContentRevision`, last 30 per section).
- Public site receives the content in `/api/bootstrap/` (`store.content`, helpers `tr()` / `section()`).
- Workers stay fixed (`Roman`, `Evka`) – the panel edits them but cannot add/remove.
- Booking rules in the `[settings]` section of the DB config (all optional, defaults = previous behaviour):
  `break_minutes` (15), `public_lead_days` (2 = today + tomorrow closed online), `admin_days_ahead` (180).
- Public bookings must match an active service (name + duration) and, if enabled, include `consent`
  (stored in `Reservation.consent_at`). Registration and reviews also require consent.
- E-mail approve links are signed (`?t=` token). Links without token keep working only for reservations
  created before this change (`consent_at` is NULL).
- The panel intentionally shows **no earnings / revenue** and no per-therapist comparison.
- Tests: `DEBUG=True python manage.py test viewer`.

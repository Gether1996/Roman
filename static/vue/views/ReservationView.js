const { defineComponent, ref, reactive, computed, onMounted, onBeforeUnmount, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { phoneHref } from '../utils/formatters.js';
import { addDays, addMinutes, daysBetween, groupStarts, mayFit, mondayOf, startsFor, todayIso } from '../utils/booking.js';
import { dayDate, longDate, monthName, shortDate, weekdayNames } from '../utils/dates.js';
import { forgetChoice, forgetSent, recallChoice, recallSent, rememberChoice, rememberSent } from '../utils/bookingChoice.js';
import { lastChoice, useClientChoice } from '../utils/clients.js';
import { ClientPicker, SimilarClients } from '../components/ClientPicker.js';
import { store, tr, section, canBook, phonesOf } from '../store.js';

// Booking in 3 steps, one on the screen at a time: massage -> day and time -> contact details.
// Services, prices, therapists and pass info come from the admin panel (/sprava/sluzby).

const PATH = '/reservation/';
const DONE = 'hotovo';
const TERM_GONE = 'term-gone'; // the time restored after a reload is not free any more
const WEEKS_SHOWN = 4;
const MAX_SEARCHED_DAYS = 5;
const MIN_PHONE_DIGITS = 9;
const TIMES_IN_VIEW = 190; // px: the heading of the day and at least two rows of times

const isBookingPath = (path) => path.replace(/\/$/, '') === '/reservation';
const stepLocation = (step) => ({ path: PATH, query: step === 1 ? {} : { krok: String(step) } });

function useMedia(query) {
  const list = window.matchMedia(query);
  const matches = ref(list.matches);
  const update = (event) => { matches.value = event.matches; };
  onMounted(() => list.addEventListener('change', update));
  onBeforeUnmount(() => list.removeEventListener('change', update));
  return matches;
}

/** Name, e-mail and phone: in step 3, for a new client written by the admin also in step 1. */
const ContactFields = defineComponent({
  name: 'ContactFields',
  props: { form: Object, errors: Object, admin: Boolean },
  emits: ['clear'],
  setup: () => ({ t: useI18n().t }),
  template: `
    <label class="field">
      <span>{{ t('reservation.nameSurname') }}</span>
      <input id="booking-name" v-model.trim="form.name_surname" type="text" :autocomplete="admin ? 'off' : 'name'" aria-required="true"
        :aria-invalid="!!errors.name_surname" aria-describedby="err-name" @input="$emit('clear', 'name_surname')" />
      <small v-if="errors.name_surname" id="err-name" class="field-error">{{ t(errors.name_surname) }}</small>
    </label>

    <div class="booking-field-pair">
      <label class="field">
        <span>{{ t('reservation.email') }} <small v-if="admin">{{ t('reservation.optional') }}</small></span>
        <input v-model.trim="form.email" type="email" :autocomplete="admin ? 'off' : 'email'" :aria-required="!admin"
          :aria-invalid="!!errors.email" aria-describedby="err-email" @input="$emit('clear', 'email')" />
        <small v-if="errors.email" id="err-email" class="field-error">{{ t(errors.email) }}</small>
      </label>

      <label class="field">
        <span>{{ t('reservation.phone') }} <small v-if="admin">{{ t('reservation.optional') }}</small></span>
        <input v-model.trim="form.phone" type="tel" :autocomplete="admin ? 'off' : 'tel'" :aria-required="!admin"
          :aria-invalid="!!errors.phone" aria-describedby="err-phone" @input="$emit('clear', 'phone')" />
        <small v-if="errors.phone" id="err-phone" class="field-error">{{ t(errors.phone) }}</small>
      </label>
    </div>
  `,
});

/** What the client is booking – side card, top of step 3 and the final screen. Shows only what is already chosen. */
const BookingSummary = defineComponent({
  name: 'BookingSummary',
  props: { service: Object, worker: String, date: String, slot: String, email: String, client: String, editable: Boolean, step: Number },
  emits: ['change'],
  setup() {
    const { t } = useI18n();
    return { t, tr, store, longDate, addMinutes };
  },
  template: `
    <dl class="booking-summary">
      <div v-if="client">
        <dt>{{ t('client.label') }}</dt>
        <dd><strong>{{ client }}</strong></dd>
      </div>
      <div v-if="service">
        <dt>{{ t('reservation.stepMassage') }}</dt>
        <dd>
          <strong>{{ tr(service.name) }}&nbsp;<span class="booking-nowrap">· {{ service.price }}</span></strong>
          <span>{{ worker }}</span>
        </dd>
        <dd v-if="editable && step !== 1" class="booking-summary-edit">
          <button type="button" class="booking-link" :aria-label="t('reservation.change') + ': ' + t('reservation.stepMassage')" @click="$emit('change', 1)">{{ t('reservation.change') }}</button>
        </dd>
      </div>
      <div v-if="service && slot">
        <dt>{{ t('reservation.stepTerm') }}</dt>
        <dd><strong>{{ longDate(date, store.language) }}, <span class="booking-nowrap">{{ slot }} – {{ addMinutes(slot, service.duration) }}</span></strong></dd>
        <dd v-if="editable && step !== 2" class="booking-summary-edit">
          <button type="button" class="booking-link" :aria-label="t('reservation.change') + ': ' + t('reservation.stepTerm')" @click="$emit('change', 2)">{{ t('reservation.change') }}</button>
        </dd>
      </div>
      <div v-if="email">
        <dt>{{ t('reservation.email') }}</dt>
        <dd class="booking-summary-email">{{ email }}</dd>
      </div>
    </dl>
  `,
});

export const ReservationView = defineComponent({
  name: 'ReservationView',
  components: { BookingSummary, ClientPicker, ContactFields, SimilarClients },
  setup() {
    const { t, locale } = useI18n();
    const router = VueRouter.useRouter();
    const route = VueRouter.useRoute();
    const root = ref(null);

    // --- Choices ----------------------------------------------------------
    const worker = ref('');
    const selectedServiceId = ref('');
    const selectedDate = ref('');
    const selectedSlot = ref('');
    // Chosen by the client (not by the automatic search): kept even when the massage changes.
    const dayChosen = ref(false);

    const booking = computed(() => section('booking'));
    const contact = computed(() => section('contact'));
    const therapists = computed(() => section('therapists', []).filter((item) => item.visible !== false || store.isSuperuser));
    const bookableTherapists = computed(() => therapists.value.filter(canBook));
    const currentTherapist = computed(() => section('therapists', []).find((item) => item.key === worker.value) || null);
    const servicesOf = (key) => section('services', []).filter((service) => service.active !== false && (service.workers || []).includes(key));
    const services = computed(() => servicesOf(worker.value));
    const selectedService = computed(() => services.value.find((service) => service.id === selectedServiceId.value) || null);
    const duration = computed(() => Number(selectedService.value?.duration || 0));
    const withMinutes = (key) => t(key).replace('[min]', duration.value);

    // --- Steps (?krok=2) --------------------------------------------------
    const step = ref(1);
    const result = ref(null);
    const reachable = computed(() => {
      if (!selectedService.value) return 1;
      return selectedDate.value && selectedSlot.value ? 3 : 2;
    });
    const canContinue = computed(() => step.value < reachable.value);
    const steps = computed(() => [t('reservation.stepMassage'), t('reservation.stepTerm'), t('reservation.stepDetails')]);

    const wide = useMedia('(min-width: 1024px)'); // the summary has its own card
    const phone = useMedia('(max-width: 767px)'); // the button of step 3 stays at the bottom of the screen
    const showBar = computed(() => !wide.value && step.value !== DONE && !!selectedService.value && (step.value !== 3 || phone.value));

    /** The address decides about the step, so Back in the browser returns one step. */
    function syncStep() {
      if (!isBookingPath(route.path)) return;
      const wanted = String(route.query.krok || '1');
      if (wanted === DONE && result.value) {
        step.value = DONE;
        return;
      }
      result.value = null;
      forgetSent(); // a new reservation has started
      const allowed = Math.min(Math.max(Math.trunc(Number(wanted)) || 1, 1), reachable.value);
      step.value = allowed;
      if (String(allowed) !== wanted) router.replace(stepLocation(allowed));
    }

    function goStep(target) {
      if (submitting.value) return;
      // Returning uses the browser history when it can. Never for a next step: after a reload
      // the previous entry may belong to the old page and the choices would be lost.
      const returning = target < step.value && window.history.state?.back === router.resolve(stepLocation(target)).fullPath;
      if (returning) router.back();
      else router.push(stepLocation(target));
    }

    // --- Step 1: therapist and massage ------------------------------------
    function pickWorker(key) {
      if (worker.value === key) return;
      worker.value = key;
      if (!selectedService.value) selectedServiceId.value = '';
      clearTerm();
      daysLoaded.value = false;
      loadDays();
    }

    function chooseService(service) {
      selectedServiceId.value = service.id;
      if (selectedSlot.value && !starts.value.includes(selectedSlot.value)) selectedSlot.value = '';
      goStep(2);
    }

    // --- Step 2: day and time ---------------------------------------------
    const days = ref([]);
    const daysLoaded = ref(false);
    const daysLoading = ref(false);
    const daysError = ref(false);
    const checkedDays = ref({}); // date -> its free starts, known after asking for the times
    const daySlots = ref([]);
    const slotsLoading = ref(false);
    const slotsError = ref(false);
    const searchPaused = ref(false);
    const conflict = ref(null);
    const page = ref(0);

    // Each new choice makes older, still running requests obsolete – a late answer
    // must not overwrite the times of the therapist / day selected meanwhile.
    let daysRequest = 0;
    let slotsRequest = 0;
    let searchedAfter = '';

    const starts = computed(() => (duration.value ? startsFor(daySlots.value, duration.value) : []));
    const startGroups = computed(() => groupStarts(starts.value));

    const possibleDays = computed(() => days.value.filter((day) => mayFit(day.count, duration.value)).map((day) => day.date));
    const openDays = computed(() => possibleDays.value.filter((date) => {
      const known = checkedDays.value[date];
      return !known || startsFor(known, duration.value).length > 0;
    }));
    const noTerm = computed(() => daysLoaded.value && !openDays.value.length);

    const gridStart = computed(() => (possibleDays.value.length ? mondayOf(possibleDays.value[0]) : ''));
    const lastPage = computed(() => (gridStart.value
      ? Math.floor(daysBetween(gridStart.value, possibleDays.value[possibleDays.value.length - 1]) / (WEEKS_SHOWN * 7)) : 0));
    const calendarDays = computed(() => {
      if (!gridStart.value) return [];
      const open = new Set(openDays.value);
      const first = addDays(gridStart.value, page.value * WEEKS_SHOWN * 7);
      return Array.from({ length: WEEKS_SHOWN * 7 }, (_, index) => {
        const date = addDays(first, index);
        return { date, number: Number(date.slice(8)), open: open.has(date) };
      });
    });
    const calendarTitle = computed(() => {
      const list = calendarDays.value;
      if (!list.length) return '';
      const from = monthName(list[0].date, locale.value);
      const to = monthName(list[list.length - 1].date, locale.value);
      return from === to ? from : `${from} – ${to}`;
    });

    function showPageOf(date) {
      page.value = date && gridStart.value
        ? Math.min(lastPage.value, Math.max(0, Math.floor(daysBetween(gridStart.value, date) / (WEEKS_SHOWN * 7)))) : 0;
    }
    watch(gridStart, () => showPageOf(selectedDate.value));

    function clearTerm() {
      slotsRequest += 1;
      slotsLoading.value = false;
      slotsError.value = false;
      searchPaused.value = false;
      selectedDate.value = '';
      selectedSlot.value = '';
      daySlots.value = [];
      dayChosen.value = false;
      conflict.value = null;
    }

    async function loadDays() {
      daysRequest += 1;
      const request = daysRequest;
      checkedDays.value = {};
      daysLoading.value = true;
      daysError.value = false;
      try {
        const response = await fetchJSON(`/check_available_slots_ahead/${worker.value}/`);
        if (request !== daysRequest) return;
        days.value = (response.events || []).map((event) => ({
          date: String(event.start).slice(0, 10),
          count: event.extendedProps?.available_count || 0,
        }));
        daysLoaded.value = true;
      } catch (error) {
        if (request !== daysRequest) return;
        daysError.value = true;
      }
      daysLoading.value = false;
      if (daysLoaded.value && !daysError.value && step.value === 2) ensureDay();
    }

    async function fetchSlots(date) {
      const response = await fetchJSON('/check_available_slots/', {
        method: 'POST',
        body: JSON.stringify({ worker: worker.value, selectedDate: date }),
      });
      return response.available_slots || [];
    }

    // The page must not shrink and jump while other times are being loaded.
    const timesHeight = ref(0);
    const timesBox = () => root.value?.querySelector('.booking-times');
    watch(slotsLoading, (loading) => { if (!loading) timesHeight.value = 0; });

    function startSlotsRequest() {
      timesHeight.value = timesBox()?.offsetHeight || 0;
      slotsRequest += 1;
      selectedSlot.value = '';
      daySlots.value = [];
      slotsLoading.value = true;
      slotsError.value = false;
      searchPaused.value = false;
      return slotsRequest;
    }

    async function loadDay(date) {
      const request = startSlotsRequest();
      selectedDate.value = date;
      dayChosen.value = true;
      showPageOf(date);
      await fillTimes(request, date);
    }

    /** False = something else was chosen meanwhile. */
    async function fillTimes(request, date) {
      try {
        const slots = await fetchSlots(date);
        if (request !== slotsRequest) return false;
        daySlots.value = slots;
        checkedDays.value = { ...checkedDays.value, [date]: slots };
      } catch (error) {
        if (request !== slotsRequest) return false;
        slotsError.value = true;
      }
      slotsLoading.value = false;
      return true;
    }

    /** Small screens: after choosing a day its heading and times must be seen, otherwise nothing seems to happen. */
    async function revealTimes() {
      await nextTick();
      if (wide.value || step.value !== 2 || !timesBox()) return;
      const { top } = timesBox().getBoundingClientRect();
      const bottom = root.value.querySelector('.booking-bar')?.getBoundingClientRect().top ?? window.innerHeight;
      if (top < 0 || top + TIMES_IN_VIEW > bottom) window.scrollBy({ top: top - 8 }); // smooth unless less motion is wanted
    }

    async function pickDay(date) {
      conflict.value = null;
      const loaded = loadDay(date);
      revealTimes();
      await loaded;
      if (selectedDate.value === date) revealTimes();
    }

    /** Choose the nearest day with room for the whole massage: first after the given day, then before it. */
    async function findDay(after = '') {
      const request = startSlotsRequest();
      const candidates = [
        ...openDays.value.filter((date) => date > after),
        ...openDays.value.filter((date) => date < after),
      ];
      searchedAfter = after;
      selectedDate.value = '';
      dayChosen.value = false;
      for (const date of candidates.slice(0, MAX_SEARCHED_DAYS)) {
        let slots;
        try {
          slots = await fetchSlots(date);
        } catch (error) {
          if (request === slotsRequest) {
            slotsError.value = true;
            slotsLoading.value = false;
          }
          return;
        }
        if (request !== slotsRequest) return;
        checkedDays.value = { ...checkedDays.value, [date]: slots };
        if (startsFor(slots, duration.value).length) {
          daySlots.value = slots;
          selectedDate.value = date;
          slotsLoading.value = false;
          showPageOf(date);
          return;
        }
      }
      slotsLoading.value = false;
      searchPaused.value = openDays.value.length > 0;
    }

    /** Buttons that disappear after the click would drop the keyboard focus to the page start. */
    async function keepFocus(action) {
      await action;
      await nextTick();
      if (document.activeElement === document.body || !document.activeElement) {
        timesBox()?.focus({ preventScroll: true });
      }
    }

    const findNextDay = () => { conflict.value = null; return keepFocus(findDay(selectedDate.value || searchedAfter).then(revealTimes)); };
    const retryDays = () => keepFocus(loadDays());
    const retrySlots = () => keepFocus(selectedDate.value ? loadDay(selectedDate.value) : findDay(searchedAfter));

    /** The client always sees some times: keep a fitting or hand-picked day, otherwise find one. */
    function ensureDay() {
      if (selectedDate.value && (dayChosen.value || slotsLoading.value || slotsError.value || starts.value.length)) return;
      findDay();
    }

    function openTerm() {
      if (daysLoading.value) return;
      if (daysLoaded.value && !daysError.value) ensureDay();
      else loadDays();
    }

    function pickSlot(slot) {
      selectedSlot.value = slot;
      dayChosen.value = true;
      conflict.value = null;
      goStep(3);
    }

    // --- Step 3: contact details ------------------------------------------
    const form = reactive({ name_surname: '', email: '', phone: '', note: '' });
    const noteOpen = ref(false);
    const consent = ref(false);
    const needsConsent = computed(() => !store.isSuperuser && booking.value.require_consent !== false);
    const fieldErrors = ref({}); // keys, translated when shown
    const submitting = ref(false);
    const submitError = ref(null); // answer of the server, translated when shown

    const errorText = computed(() => (submitError.value
      ? localizedBackendMessage(submitError.value, locale.value, t('reservation.failed')) : ''));
    const conflictText = computed(() => {
      if (!conflict.value) return '';
      if (conflict.value === TERM_GONE) return t('reservation.termGone');
      return `${localizedBackendMessage(conflict.value, locale.value, t('reservation.failed'))} ${t('reservation.keptData')}`;
    });

    // Admin: the client may be chosen in step 1 (a phone call starts with the name) or at the end.
    const clients = ref([]);
    const clientsLoading = ref(false);
    const clientsFailed = ref(false);
    const { client, clientQuery, contactOpen, clientError, requireClient, pickClient, newClient, editContact, clearClient, forgetClient } = useClientChoice(form, 'booking-name', 'booking-client');
    const contactShown = computed(() => !store.isSuperuser || contactOpen.value);
    const lastTime = computed(() => lastChoice(client.value, section('services', []), therapists.value));
    const lastTimeText = computed(() => (lastTime.value ? `${tr(lastTime.value.service.name)} · ${lastTime.value.worker}` : ''));
    watch(client, () => { fieldErrors.value = {}; });

    function repeatLast() {
      const { worker: key, service } = lastTime.value;
      pickWorker(key);
      chooseService(service);
    }

    async function loadBootstrap() {
      clientsFailed.value = false;
      clientsLoading.value = true;
      try {
        const data = await fetchJSON('/api/reservation-bootstrap/');
        clients.value = data.user_options || [];
        // The answer may come after the client has started typing.
        for (const name of ['name_surname', 'email', 'phone']) {
          if (form[name] || !data.prefill?.[name]) continue;
          form[name] = data.prefill[name];
          clearFieldError(name);
        }
      } catch (error) {
        // Only the prefilled contact details are missing – booking still works.
        clientsFailed.value = true;
      }
      clientsLoading.value = false;
    }

    async function openNote() {
      noteOpen.value = true;
      await nextTick();
      root.value?.querySelector('#booking-note')?.focus();
    }

    function validateForm() {
      const errors = {};
      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      if (!form.name_surname.trim()) {
        errors.name_surname = 'reservation.errorNoName';
      } else if (form.name_surname.trim().length > 150) {
        errors.name_surname = 'reservation.errorNameTooLong';
      }

      if (!store.isSuperuser) {
        if (!form.email.trim()) {
          errors.email = 'reservation.errorNoEmail';
        } else if (!emailPattern.test(form.email.trim())) {
          errors.email = 'reservation.errorInvalidEmail';
        }
        if (!form.phone.trim()) {
          errors.phone = 'reservation.errorNoPhone';
        } else if (form.phone.replace(/\D/g, '').length < MIN_PHONE_DIGITS) {
          errors.phone = 'reservation.errorInvalidPhone';
        }
      }

      if (form.phone.trim().length > 20) {
        errors.phone = 'reservation.errorPhoneTooLong';
      }
      if (form.note.trim().length > 200) {
        errors.note = 'reservation.errorNoteTooLong';
      }
      if (needsConsent.value && !consent.value) {
        errors.consent = 'reservation.errorConsent';
      }

      return errors;
    }

    function clearFieldError(name) {
      if (fieldErrors.value[name]) {
        fieldErrors.value = { ...fieldErrors.value, [name]: '' };
      }
    }

    function focusFirstError() {
      const el = root.value?.querySelector('.booking-panel [aria-invalid="true"]');
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'center' });
    }

    async function submitReservation() {
      if (submitting.value || reachable.value < 3) return;

      submitError.value = null;
      if (store.isSuperuser && !(await requireClient(clients.value))) return;
      fieldErrors.value = validateForm();
      if (Object.keys(fieldErrors.value).length) {
        if (fieldErrors.value.note) noteOpen.value = true;
        if (fieldErrors.value.name_surname || fieldErrors.value.phone) contactOpen.value = true;
        await nextTick();
        focusFirstError();
        return;
      }

      submitting.value = true;
      const booked = {
        service: selectedService.value,
        worker: worker.value,
        date: selectedDate.value,
        slot: selectedSlot.value,
        name: form.name_surname,
        email: form.email,
        admin: store.isSuperuser,
        role: store.role,
      };
      let failure = null;
      try {
        const answer = await fetchJSON('/create_reservation/', {
          method: 'POST',
          body: JSON.stringify({
            massageName: booked.service.backend_name,
            selectedDate: booked.date,
            worker: booked.worker,
            duration: Number(booked.service.duration),
            timeSlot: booked.slot,
            nameSurname: form.name_surname,
            email: form.email,
            phone: form.phone,
            note: form.note,
            consent: needsConsent.value ? consent.value : undefined,
          }),
        });
        booked.mail = answer.client_email;
      } catch (error) {
        failure = error.data || {};
      }
      submitting.value = false;
      if (!failure) {
        forgetChoice();
        rememberSent({ ...booked, service: booked.service.id });
      }
      if (!root.value) return; // the client has left the page meanwhile

      if (!failure) {
        finishBooking(booked);
      } else if (failure.error_code === 'TIME_SLOT_TAKEN') {
        // Somebody was faster – offer the current free times, keep the filled form.
        conflict.value = failure;
        loadDays();
        loadDay(booked.date);
        goStep(2);
      } else {
        submitError.value = failure;
      }
    }

    /** The choices are cleared, so Back in the browser cannot send the same booking again. */
    function finishBooking(booked) {
      clearTerm();
      selectedServiceId.value = '';
      daysLoaded.value = false;
      form.note = '';
      noteOpen.value = false;
      consent.value = false;
      if (booked.admin) {
        forgetClient();
        loadBootstrap(); // the new client and the new visit are offered next time
      }
      result.value = booked;
      router.replace(stepLocation(DONE));
    }

    // --- Pass (permanentka) price list ------------------------------------
    const activePassId = ref('');
    const passOf = (service) => section('passes', []).find((item) => item.id === service.pass_id && item.enabled !== false) || null;
    const activePass = computed(() => section('passes', []).find((item) => item.id === activePassId.value && item.enabled !== false) || null);
    let passOpener = null;

    async function openPass(service, event) {
      passOpener = event.currentTarget;
      activePassId.value = service.pass_id;
      await nextTick();
      document.querySelector('.sm-info-card .modal-close')?.focus();
    }

    function closePass() {
      activePassId.value = '';
      passOpener?.focus();
    }

    function keepFocusInPass(event) {
      const controls = event.currentTarget.querySelectorAll('button');
      const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
      if (document.activeElement !== edge) return;
      event.preventDefault();
      (event.shiftKey ? controls[controls.length - 1] : controls[0]).focus();
    }

    // Signing in during the booking: fill in the contact details, the admin gets a longer calendar.
    watch(() => store.isAuthenticated, () => {
      loadBootstrap();
      if (store.isSuperuser && form.name_surname) { // already typed before signing in
        client.value = { id: '' };
        contactOpen.value = true;
      }
      if (worker.value && store.isSuperuser) loadDays();
    });

    // --- After a reload ---------------------------------------------------
    /** Brings back only what is still offered; personal data are never kept. */
    function restoreChoice() {
      const saved = recallChoice();
      if (!saved || !bookableTherapists.value.some((item) => item.key === saved.worker)) return;
      worker.value = saved.worker;
      loadDays();
      if (!services.value.some((service) => service.id === saved.service)) return;
      selectedServiceId.value = saved.service;
      if (saved.date && saved.date >= todayIso()) {
        selectedDate.value = saved.date;
        selectedSlot.value = saved.slot;
        dayChosen.value = !!saved.slot;
        recheckTerm();
      } else if (saved.slot) {
        conflict.value = TERM_GONE;
      }
    }

    /** Never promises an e-mail that did not go out. */
    const doneText = computed(() => {
      if (result.value?.mail === 'failed') return t('reservation.doneMailFailed');
      if (result.value?.mail === 'limited') return t('reservation.doneMailLimited');
      return tr(booking.value.success_message);
    });

    /** The final screen without the name and e-mail, those are not kept. */
    function restoreSent() {
      const sent = route.query.krok === DONE && recallSent();
      const service = sent && section('services', []).find((item) => item.id === sent.service);
      if (service) result.value = { ...sent, service, admin: store.isSuperuser };
    }

    /** The time stays chosen while it is being checked; a failed check is left to the server when sending. */
    async function recheckTerm() {
      slotsRequest += 1;
      slotsLoading.value = true;
      if (!await fillTimes(slotsRequest, selectedDate.value) || slotsError.value || submitting.value) return;
      if (selectedSlot.value && !starts.value.includes(selectedSlot.value)) {
        selectedSlot.value = '';
        conflict.value = TERM_GONE;
        dayChosen.value = starts.value.length > 0; // a full day is replaced by the nearest free one
        if (step.value === 3) goStep(2);
      }
      if (step.value === 2 && daysLoaded.value && !daysError.value) ensureDay();
    }

    function saveChoice() {
      if (result.value) {
        forgetChoice();
        return;
      }
      rememberChoice({
        role: store.role, worker: worker.value, service: selectedServiceId.value, date: selectedDate.value, slot: selectedSlot.value,
      });
    }

    // Without the content nothing can be checked, so the saved choice waits for the next load.
    if (store.content) {
      restoreSent();
      if (!result.value) restoreChoice();
      saveChoice();
    }
    watch([worker, selectedServiceId, selectedDate, selectedSlot, () => store.role], saveChoice);

    // --- Page -------------------------------------------------------------
    // CSS needs to know about the booking outside this component: the menu scrolls away
    // on mobile and the cookie notice must not cover the bar with the price.
    const htmlClasses = document.documentElement.classList;
    const inProgress = computed(() => step.value !== 1 || !!selectedService.value);
    watch(inProgress, (value) => htmlClasses.toggle('booking-active', value), { immediate: true });
    watch(step, (now) => htmlClasses.toggle('booking-focused', now === 2 || now === 3)); // without the footer
    watch(() => [route.path, route.query.krok], syncStep, { immediate: true });

    /** Every step starts at its top with the focus on its heading. */
    watch(step, async (now) => {
      if (now === 2) openTerm();
      await nextTick();
      if (!root.value) return;
      const compact = !wide.value && (now === 2 || now === 3);
      window.scrollTo({ top: compact ? root.value.getBoundingClientRect().top + window.scrollY : 0, behavior: 'instant' });
      root.value.querySelector('.booking-title')?.focus({ preventScroll: true });
    });

    onMounted(() => {
      htmlClasses.add('booking-open');
      if (bookableTherapists.value.length === 1) pickWorker(bookableTherapists.value[0].key);
      loadBootstrap();
    });

    onBeforeUnmount(() => {
      htmlClasses.remove('booking-open', 'booking-active', 'booking-focused');
    });

    return {
      t, locale, tr, store, root, wide, phone, showBar, booking, contact, phonesOf, phoneHref, DONE,
      step, steps, reachable, canContinue, goStep, result,
      therapists, bookableTherapists, currentTherapist, canBook, worker, pickWorker,
      services, selectedServiceId, selectedService, chooseService, passOf, activePass, openPass, closePass, keepFocusInPass,
      daysLoaded, daysLoading, daysError, retryDays, noTerm, calendarDays, calendarTitle, page, lastPage, weekdayNames,
      selectedDate, pickDay, slotsLoading, slotsError, timesHeight, retrySlots, searchPaused, findNextDay, starts, startGroups, selectedSlot, pickSlot,
      withMinutes, conflictText, dayDate, longDate, shortDate, monthName,
      form, noteOpen, openNote, consent, needsConsent, fieldErrors, clearFieldError, submitting, errorText, submitReservation, doneText,
      clients, clientsLoading, clientsFailed, loadBootstrap, client, clientQuery, contactOpen, contactShown, clientError,
      pickClient, newClient, editContact, clearClient, lastTimeText, repeatLast,
    };
  },
  template: `
    <section ref="root" class="booking" :class="'booking-step-' + step">
      <div class="container-shell booking-shell">

        <!-- After sending -->
        <div v-if="step === DONE" class="booking-done">
          <span class="booking-done-icon"><i class="fa-solid" :class="result.admin ? 'fa-check' : 'fa-paper-plane'" aria-hidden="true"></i></span>
          <h1 class="booking-title" tabindex="-1">{{ result.admin ? t('reservation.doneCreated') : t('reservation.donePending') }}</h1>
          <p v-if="!result.admin">{{ doneText }}</p>
          <p v-else-if="result.name">{{ result.name }}</p>
          <p v-if="result.admin && result.mail === 'failed'" class="booking-done-warning">{{ t('reservation.doneAdminMailFailed') }}</p>
          <booking-summary :service="result.service" :worker="result.worker" :date="result.date" :slot="result.slot" :email="result.admin ? '' : result.email" />
          <div v-if="!result.admin" class="booking-done-contact">
            <p v-if="contact.address">
              <i class="fa-solid fa-location-dot" aria-hidden="true"></i>
              <a v-if="contact.maps_url" :href="contact.maps_url" target="_blank" rel="noopener" class="booking-link">{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></a>
              <span v-else>{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></span>
            </p>
            <p v-if="phonesOf(result.worker).length">
              <i class="fa-solid fa-phone" aria-hidden="true"></i>
              <span>{{ t('reservation.needChange') }}</span>
              <a v-for="item in phonesOf(result.worker)" :key="item.number" :href="phoneHref(item.number)" class="booking-link">{{ item.number }}</a>
            </p>
          </div>
          <div class="booking-done-actions">
            <template v-if="result.admin">
              <router-link to="/reservation/" class="btn btn-primary-strong">{{ t('reservation.another') }}</router-link>
              <router-link to="/all_reservations/" class="btn btn-secondary-soft">{{ t('admin.reservationsTitle') }}</router-link>
            </template>
            <template v-else>
              <router-link to="/" class="btn btn-primary-strong">{{ t('reservation.backHome') }}</router-link>
              <router-link v-if="store.isAuthenticated" to="/profile/" class="btn btn-secondary-soft">{{ t('profile.title') }}</router-link>
            </template>
          </div>
        </div>

        <template v-else>
          <nav class="booking-progress" :aria-label="t('reservation.progress')">
            <button v-if="step > 1" type="button" class="booking-back" :disabled="submitting" @click="goStep(step - 1)">
              <i class="fa-solid fa-chevron-left"></i> {{ t('reservation.back') }}
            </button>
            <ol>
              <li v-for="(label, index) in steps" :key="index" :class="{ done: index + 1 < step, current: index + 1 === step }">
                <button v-if="index + 1 !== step && index + 1 <= reachable" type="button" :disabled="submitting" @click="goStep(index + 1)">{{ label }}</button>
                <span v-else :aria-current="index + 1 === step ? 'step' : undefined">{{ label }}</span>
              </li>
            </ol>
          </nav>

          <div class="booking-layout" :class="{ 'has-aside': wide && selectedService, 'has-times': step === 2 && !daysError && !noTerm }">
            <!-- Step 1: therapist and massage -->
            <div v-if="step === 1" key="1" class="booking-panel">
              <header class="booking-intro">
                <h1 class="booking-title" tabindex="-1">{{ tr(booking.title) || t('reservation.title') }}</h1>
                <p>{{ store.isSuperuser ? t('reservation.subtitleAdmin') : (tr(booking.subtitle) || t('reservation.subtitle')) }}</p>
              </header>
              <div v-if="tr(booking.notice)" class="booking-notice" role="status">
                <i class="fa-solid fa-circle-info"></i>
                <span>{{ tr(booking.notice) }}</span>
              </div>

              <client-picker
                v-if="store.isSuperuser" id="booking-client" v-model:query="clientQuery" class="booking-client" :lang="locale"
                :clients="clients" :loading="clientsLoading" :failed="clientsFailed" :client="client" :contact="form"
                :repeat="lastTimeText" :hint="t('client.later')" :editing="contactOpen"
                @pick="pickClient" @create="newClient" @clear="clearClient" @repeat="repeatLast" @retry="loadBootstrap"
              />
              <template v-if="store.isSuperuser && contactOpen">
                <div class="booking-new-client"><contact-fields :form="form" :errors="fieldErrors" admin @clear="clearFieldError" /></div>
                <similar-clients :clients="clients" :client="client" :contact="form" :lang="locale" @pick="pickClient" />
              </template>

              <h2>{{ t('reservation.pickWorker') }}</h2>
              <div class="worker-grid" role="group" :aria-label="t('reservation.pickWorker')">
                <button
                  v-for="therapist in therapists"
                  :key="therapist.key"
                  type="button"
                  class="worker-card"
                  :class="{ active: worker === therapist.key }"
                  :aria-pressed="worker === therapist.key"
                  :disabled="!canBook(therapist)"
                  @click="pickWorker(therapist.key)"
                >
                  <img :src="therapist.photo_small || therapist.photo" alt="" width="56" height="56" />
                  <span>
                    <strong>{{ therapist.key }}</strong>
                    <small v-if="therapist.booking_enabled === false">{{ t('reservation.workerOff') }}</small>
                  </span>
                </button>
              </div>
              <p v-if="currentTherapist && tr(currentTherapist.booking_note)" class="booking-notice booking-notice-inline">
                <i class="fa-solid fa-circle-info"></i> <span>{{ tr(currentTherapist.booking_note) }}</span>
              </p>
              <p v-if="!bookableTherapists.length" class="booking-calls">
                <a v-for="item in phonesOf('')" :key="item.number" :href="phoneHref(item.number)" class="btn btn-secondary-soft"><i class="fa-solid fa-phone"></i> {{ item.label }} {{ item.number }}</a>
              </p>

              <template v-if="worker">
                <h2>{{ t('reservation.pickService') }}</h2>
                <ul class="service-list">
                  <li v-for="service in services" :key="service.id">
                    <button type="button" class="service-card" :class="{ active: selectedServiceId === service.id }"
                      :aria-pressed="selectedServiceId === service.id" @click="chooseService(service)">
                      <strong>{{ tr(service.name) }}</strong>
                      <span>{{ service.price }}</span>
                    </button>
                    <button v-if="passOf(service)" type="button" class="booking-link" aria-haspopup="dialog" @click="openPass(service, $event)">{{ t('reservation.passPrices') }}</button>
                  </li>
                </ul>
              </template>
            </div>

            <!-- Step 2: day and time -->
            <div v-else-if="step === 2" key="2" class="booking-panel">
              <div class="booking-days">
                <h1 class="booking-title" tabindex="-1">{{ t('reservation.pickTerm') }}</h1>
                <p v-if="conflictText" class="stage-error" role="alert">{{ conflictText }}</p>

                <div v-if="daysError" class="stage-error" role="alert">
                  <p>{{ t('reservation.loadFailed') }}</p>
                  <button type="button" class="btn btn-secondary-soft" @click="retryDays()">{{ t('reservation.retry') }}</button>
                </div>
                <div v-else-if="!daysLoaded" class="stage-loading booking-calendar-loading" role="status">
                  <span class="calendar-spinner"></span> {{ t('reservation.loadingDays') }}
                </div>

                <template v-else-if="!noTerm">
                  <div class="day-head">
                    <button type="button" :disabled="page === 0" :aria-label="t('reservation.prevWeeks')" @click="page -= 1"><i class="fa-solid fa-chevron-left"></i></button>
                    <strong aria-live="polite">{{ calendarTitle }}</strong>
                    <button type="button" :disabled="page >= lastPage" :aria-label="t('reservation.nextWeeks')" @click="page += 1"><i class="fa-solid fa-chevron-right"></i></button>
                  </div>
                  <div class="day-grid" role="group" :aria-label="t('reservation.pickDate')">
                    <span v-for="name in weekdayNames(locale)" :key="name" class="day-name" aria-hidden="true">{{ name }}</span>
                    <button
                      v-for="day in calendarDays"
                      :key="day.date"
                      type="button"
                      class="day-button"
                      :class="{ open: day.open, active: day.date === selectedDate }"
                      :disabled="!day.open && day.date !== selectedDate"
                      :aria-pressed="day.date === selectedDate"
                      :aria-label="longDate(day.date, locale)"
                      @click="pickDay(day.date)"
                    >{{ day.number }}<small v-if="day.number === 1">{{ monthName(day.date, locale, 'short') }}</small></button>
                  </div>
                </template>
              </div>

              <template v-if="daysLoaded && !daysError">
                <div v-if="noTerm" class="booking-empty booking-times" tabindex="-1" role="status">
                  <p>{{ withMinutes('reservation.noTerm') }}</p>
                  <div class="booking-calls">
                    <a v-for="item in phonesOf(worker)" :key="item.number" :href="phoneHref(item.number)" class="btn btn-primary-strong"><i class="fa-solid fa-phone"></i> {{ item.number }}</a>
                    <button type="button" class="btn btn-secondary-soft" @click="goStep(1)">{{ bookableTherapists.length > 1 ? t('reservation.otherWorker') : t('reservation.otherService') }}</button>
                  </div>
                </div>

                <div v-else class="booking-times" tabindex="-1" :style="timesHeight ? { minHeight: timesHeight + 'px' } : null">
                  <h2 v-if="selectedDate" aria-live="polite">{{ dayDate(selectedDate, locale) }}</h2>
                  <div v-if="slotsLoading" class="stage-loading" role="status">
                    <span class="calendar-spinner"></span> {{ selectedDate ? t('reservation.loadingSlots') : t('reservation.searchingDay') }}
                  </div>
                  <div v-else-if="slotsError" class="stage-error" role="alert">
                    <p>{{ t('reservation.loadFailed') }}</p>
                    <button type="button" class="btn btn-secondary-soft" @click="retrySlots()">{{ t('reservation.retry') }}</button>
                  </div>
                  <div v-else-if="searchPaused || !starts.length" class="booking-empty" role="status">
                    <p>{{ withMinutes(searchPaused ? 'reservation.searchPaused' : 'reservation.dayTooShort') }}</p>
                    <button type="button" class="btn btn-secondary-soft" @click="findNextDay()">{{ searchPaused ? t('reservation.searchMore') : t('reservation.findDay') }}</button>
                  </div>
                  <template v-else>
                    <div v-for="group in startGroups" :key="group.key" class="slot-group" role="group" :aria-label="t('reservation.' + group.key)">
                      <h3>{{ t('reservation.' + group.key) }}</h3>
                      <div class="slot-grid">
                        <template v-for="(slot, index) in group.cells" :key="index">
                          <button v-if="slot" type="button" class="slot-button" :class="{ active: selectedSlot === slot }"
                            :aria-pressed="selectedSlot === slot" @click="pickSlot(slot)">{{ slot }}</button>
                          <span v-else></span>
                        </template>
                      </div>
                    </div>
                  </template>
                </div>
              </template>
            </div>

            <!-- Step 3: contact details -->
            <div v-else key="3" class="booking-panel">
              <h1 class="booking-title" tabindex="-1">{{ store.isSuperuser ? t('reservation.clientDetails') : t('reservation.details') }}</h1>
              <booking-summary v-if="!wide" :service="selectedService" :worker="worker" :date="selectedDate" :slot="selectedSlot" editable @change="goStep" />

              <client-picker
                v-if="store.isSuperuser" id="booking-client" v-model:query="clientQuery" class="booking-client" :lang="locale"
                :clients="clients" :loading="clientsLoading" :failed="clientsFailed" :client="client" :contact="form"
                :errors="clientError" editable :editing="contactOpen"
                @pick="pickClient" @create="newClient" @clear="clearClient" @edit="editContact" @retry="loadBootstrap"
              />

              <form id="booking-form" novalidate @submit.prevent="submitReservation()">
                <contact-fields v-if="contactShown" :form="form" :errors="fieldErrors" :admin="store.isSuperuser" @clear="clearFieldError" />
                <similar-clients v-if="store.isSuperuser" :clients="clients" :client="client" :contact="form" :lang="locale" @pick="pickClient" />

                <button v-if="!noteOpen && !form.note" type="button" class="booking-link booking-note-toggle" aria-expanded="false" @click="openNote()">+ {{ t('reservation.addNote') }} {{ t('reservation.optional') }}</button>
                <label v-else class="field">
                  <span>{{ t('reservation.note') }} <small>{{ t('reservation.optional') }}</small></span>
                  <textarea id="booking-note" v-model.trim="form.note" rows="3"
                    :aria-invalid="!!fieldErrors.note" aria-describedby="err-note" @input="clearFieldError('note')"></textarea>
                  <small v-if="fieldErrors.note" id="err-note" class="field-error">{{ t(fieldErrors.note) }}</small>
                  <small class="field-count">{{ form.note.length }}/200</small>
                </label>

                <label v-if="needsConsent" class="consent-check">
                  <input type="checkbox" v-model="consent" aria-required="true" :aria-invalid="!!fieldErrors.consent" aria-describedby="err-consent" @change="clearFieldError('consent')" />
                  <i18n-t keypath="consent.booking" tag="span" scope="global">
                    <template #terms><router-link to="/obchodne-podmienky/" target="_blank">{{ t('consent.bookingTerms') }}</router-link></template>
                    <template #privacy><router-link to="/ochrana-osobnych-udajov/" target="_blank">{{ t('consent.privacy') }}</router-link></template>
                  </i18n-t>
                </label>
                <p v-if="fieldErrors.consent" id="err-consent" class="field-error consent-error">{{ t(fieldErrors.consent) }}</p>

                <p v-if="!store.isSuperuser" class="booking-promise">{{ t('reservation.emailPromise') }}</p>
                <template v-if="!phone">
                  <p v-if="errorText" class="form-error" role="alert">{{ errorText }}</p>
                  <button type="submit" class="btn btn-primary-strong booking-submit" :disabled="submitting">
                    {{ submitting ? t('reservation.sending') : (store.isSuperuser ? t('reservation.create') : t('reservation.send')) }}
                  </button>
                </template>
              </form>
            </div>

            <aside v-if="wide && selectedService" class="booking-aside glass-panel" aria-labelledby="booking-summary-title">
              <h2 id="booking-summary-title">{{ store.isSuperuser ? t('reservation.title') : t('reservation.summaryTitle') }}</h2>
              <booking-summary :service="selectedService" :worker="worker" :date="selectedDate" :slot="selectedSlot" :client="client && step === 2 ? form.name_surname : ''" :step="step" editable @change="goStep" />
              <button v-if="canContinue" type="button" class="btn btn-primary-strong wide-button" @click="goStep(step + 1)">{{ t('reservation.continue') }}</button>
            </aside>
          </div>
        </template>
      </div>

      <!-- Mobile and tablet: what is being booked and for how much; in step 3 only the button, on a phone -->
      <div v-if="showBar" class="booking-bar">
        <div v-if="step === 3" class="container-shell booking-bar-send">
          <p v-if="errorText" class="form-error" role="alert">{{ errorText }}</p>
          <button type="submit" form="booking-form" class="btn btn-primary-strong booking-submit" :disabled="submitting">
            {{ submitting ? t('reservation.sending') : (store.isSuperuser ? t('reservation.create') : t('reservation.send')) }}
          </button>
        </div>
        <div v-else class="container-shell">
          <p class="booking-bar-text">
            <strong><span>{{ tr(selectedService.name) }}</span> · {{ selectedService.price }}</strong>
            <small v-if="selectedSlot"><span>{{ worker }} · </span>{{ shortDate(selectedDate, locale) }} {{ t('reservation.at') }} {{ selectedSlot }}</small>
            <small v-else>{{ worker }}<template v-if="!noTerm && !daysError"> · {{ t('reservation.pickTermShort') }}</template></small>
          </p>
          <button v-if="canContinue" type="button" class="btn btn-primary-strong" @click="goStep(step + 1)">{{ t('reservation.continue') }}</button>
        </div>
      </div>
    </section>

    <!-- Pass (permanentka) price list – content from the admin panel -->
    <div v-if="activePass" class="modal-shell" @click.self="closePass()" @keydown.esc="closePass()" @keydown.tab="keepFocusInPass">
      <div class="modal-card sm-info-card" role="dialog" aria-modal="true" aria-labelledby="pass-title">
        <button type="button" class="modal-close" @click="closePass()" :aria-label="t('common.close')">
          <i class="fa-solid fa-xmark"></i>
        </button>

        <div class="sm-info-icon">
          <i class="fa-solid" :class="activePass.icon || 'fa-ticket'"></i>
        </div>

        <h2 id="pass-title" class="sm-info-title">{{ tr(activePass.title) }}</h2>
        <p v-if="tr(activePass.subtitle)" class="sm-info-sub">{{ tr(activePass.subtitle) }}</p>

        <span class="sm-info-badge">{{ t('reservation.smPriceList') }}</span>

        <div class="sm-price-table">
          <div v-for="(row, index) in activePass.rows" :key="index" class="sm-price-row">
            <span>{{ tr(row.label) }}</span>
            <span class="sm-price-tag">{{ row.price }}</span>
          </div>
        </div>

        <div v-if="activePass.notes && activePass.notes.length" class="sm-info-notes">
          <p v-for="(note, index) in activePass.notes" :key="index"><i class="fa-solid fa-circle-info"></i> {{ tr(note) }}</p>
        </div>

        <button type="button" class="btn btn-primary-strong" style="margin-top:0.5rem" @click="closePass()">
          {{ t('common.close') }}
        </button>
      </div>
    </div>
  `,
});

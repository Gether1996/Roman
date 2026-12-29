const { defineComponent, ref, reactive, computed, onMounted, onBeforeUnmount, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { normalizeText } from '../utils/formatters.js';
import {
  addDays, addMinutes, daysBetween, groupStarts, longDate, mayFit, mondayOf, monthName, shortDate, startsFor, todayIso, weekdayNames,
} from '../utils/booking.js';
import { forgetChoice, recallChoice, rememberChoice } from '../utils/bookingChoice.js';
import { store, tr, section } from '../store.js';

// Booking in 3 steps, one on the screen at a time: massage -> day and time -> contact details.
// Services, prices, therapists and pass info come from the admin panel (/sprava/sluzby).

const PATH = '/reservation/';
const DONE = 'hotovo';
const TERM_GONE = 'term-gone'; // the time restored after a reload is not free any more
const WEEKS_SHOWN = 4;
const MAX_SEARCHED_DAYS = 5;
const MIN_PHONE_DIGITS = 9;

const isBookingPath = (path) => path.replace(/\/$/, '') === '/reservation';
const stepLocation = (step) => ({ path: PATH, query: step === 1 ? {} : { krok: String(step) } });
const phoneHref = (number) => `tel:${String(number).replace(/[^+\d]/g, '')}`;

/** What the client is booking – side card, top of step 3 and the final screen. */
const BookingSummary = defineComponent({
  name: 'BookingSummary',
  props: { service: Object, worker: String, date: String, slot: String, email: String, editable: Boolean },
  emits: ['change'],
  setup() {
    const { t } = useI18n();
    return { t, tr, store, longDate, addMinutes };
  },
  template: `
    <dl class="booking-summary">
      <div>
        <dt>{{ t('reservation.stepMassage') }}</dt>
        <dd v-if="service">
          <strong>{{ tr(service.name) }} · {{ service.price }}</strong>
          <span>{{ worker }}</span>
        </dd>
        <dd v-else class="is-empty">{{ worker || '–' }}</dd>
        <dd v-if="editable && service" class="booking-summary-edit">
          <button type="button" class="booking-link" :aria-label="t('reservation.change') + ': ' + t('reservation.stepMassage')" @click="$emit('change', 1)">{{ t('reservation.change') }}</button>
        </dd>
      </div>
      <div>
        <dt>{{ t('reservation.stepTerm') }}</dt>
        <dd v-if="slot && service"><strong>{{ longDate(date, store.language) }}, {{ slot }}&nbsp;–&nbsp;{{ addMinutes(slot, service.duration) }}</strong></dd>
        <dd v-else class="is-empty">–</dd>
        <dd v-if="editable && slot" class="booking-summary-edit">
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
  components: { BookingSummary },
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
    const canBook = (therapist) => therapist.booking_enabled !== false || store.isSuperuser;
    const bookableTherapists = computed(() => therapists.value.filter(canBook));
    const currentTherapist = computed(() => section('therapists', []).find((item) => item.key === worker.value) || null);
    const servicesOf = (key) => section('services', []).filter((service) => service.active !== false && (service.workers || []).includes(key));
    const services = computed(() => servicesOf(worker.value));
    const selectedService = computed(() => services.value.find((service) => service.id === selectedServiceId.value) || null);
    const duration = computed(() => Number(selectedService.value?.duration || 0));
    const withMinutes = (key) => t(key).replace('[min]', duration.value);

    function phonesOf(key) {
      const phones = (contact.value.phones || []).filter((phone) => phone.number);
      const own = phones.filter((phone) => normalizeText(phone.label).includes(normalizeText(key)));
      return own.length ? own : phones;
    }

    // --- Steps (?krok=2) --------------------------------------------------
    const step = ref(1);
    const result = ref(null);
    const reachable = computed(() => {
      if (!selectedService.value) return 1;
      return selectedDate.value && selectedSlot.value ? 3 : 2;
    });
    const canContinue = computed(() => step.value < reachable.value);
    const steps = computed(() => [t('reservation.stepMassage'), t('reservation.stepTerm'), t('reservation.stepDetails')]);

    const wideQuery = window.matchMedia('(min-width: 1024px)');
    const wide = ref(wideQuery.matches);
    const onWideChange = (event) => { wide.value = event.matches; };

    /** The address decides about the step, so Back in the browser returns one step. */
    function syncStep() {
      if (!isBookingPath(route.path)) return;
      const wanted = String(route.query.krok || '1');
      if (wanted === DONE && result.value) {
        step.value = DONE;
        return;
      }
      result.value = null;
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

    function startSlotsRequest() {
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

    function pickDay(date) {
      conflict.value = null;
      return loadDay(date);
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
        root.value?.querySelector('.booking-times')?.focus({ preventScroll: true });
      }
    }

    const findNextDay = () => { conflict.value = null; return keepFocus(findDay(selectedDate.value || searchedAfter)); };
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
    const fieldErrors = ref({});
    const submitting = ref(false);
    const submitError = ref(null); // answer of the server, translated when shown

    const errorText = computed(() => (submitError.value
      ? localizedBackendMessage(submitError.value, locale.value, t('reservation.failed')) : ''));
    const conflictText = computed(() => {
      if (!conflict.value) return '';
      if (conflict.value === TERM_GONE) return t('reservation.termGone');
      return `${localizedBackendMessage(conflict.value, locale.value, t('reservation.failed'))} ${t('reservation.keptData')}`;
    });

    const userOptions = ref([]);
    const usersError = ref(false);
    const userSearch = ref('');
    const userDropdownOpen = ref(false);
    const selectedUser = ref(null);
    const filteredUsers = computed(() => {
      const query = normalizeText(userSearch.value);
      return query ? userOptions.value.filter((option) => normalizeText(option.name_surname).includes(query)) : userOptions.value;
    });

    async function loadBootstrap() {
      usersError.value = false;
      try {
        const data = await fetchJSON('/api/reservation-bootstrap/');
        userOptions.value = data.user_options || [];
        // The answer may come after the client has started typing.
        for (const name of ['name_surname', 'email', 'phone']) {
          if (form[name] || !data.prefill?.[name]) continue;
          form[name] = data.prefill[name];
          clearFieldError(name);
        }
      } catch (error) {
        // Only the prefilled contact details are missing – booking still works.
        usersError.value = true;
      }
    }

    function fillUser(option) {
      selectedUser.value = option;
      userSearch.value = '';
      userDropdownOpen.value = false;
      form.name_surname = option.name_surname || '';
      form.email = option.email || '';
      form.phone = option.phone || '';
      fieldErrors.value = {};
    }

    function clearSelectedUser() {
      selectedUser.value = null;
      form.name_surname = '';
      form.email = '';
      form.phone = '';
    }

    function onUserFocusOut(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) userDropdownOpen.value = false;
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
        errors.name_surname = t('reservation.errorNoName');
      } else if (form.name_surname.trim().length > 150) {
        errors.name_surname = t('reservation.errorNameTooLong');
      }

      if (!store.isSuperuser) {
        if (!form.email.trim()) {
          errors.email = t('reservation.errorNoEmail');
        } else if (!emailPattern.test(form.email.trim())) {
          errors.email = t('reservation.errorInvalidEmail');
        }
        if (!form.phone.trim()) {
          errors.phone = t('reservation.errorNoPhone');
        } else if (form.phone.replace(/\D/g, '').length < MIN_PHONE_DIGITS) {
          errors.phone = t('reservation.errorInvalidPhone');
        }
      }

      if (form.phone.trim().length > 20) {
        errors.phone = t('reservation.errorPhoneTooLong');
      }
      if (form.note.trim().length > 200) {
        errors.note = t('reservation.errorNoteTooLong');
      }
      if (needsConsent.value && !consent.value) {
        errors.consent = t('reservation.errorConsent');
      }

      return errors;
    }

    function clearFieldError(name) {
      if (fieldErrors.value[name]) {
        fieldErrors.value = { ...fieldErrors.value, [name]: '' };
      }
    }

    function focusFirstError() {
      const el = root.value?.querySelector('#booking-form [aria-invalid="true"]');
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'center' });
    }

    async function submitReservation() {
      if (submitting.value || reachable.value < 3) return;

      submitError.value = null;
      fieldErrors.value = validateForm();
      if (Object.keys(fieldErrors.value).length) {
        if (fieldErrors.value.note) noteOpen.value = true;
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
      };
      let failure = null;
      try {
        await fetchJSON('/create_reservation/', {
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
      } catch (error) {
        failure = error.data || {};
      }
      submitting.value = false;
      if (!failure) forgetChoice();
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
      if (booked.admin) clearSelectedUser();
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
      restoreChoice();
      saveChoice();
    }
    watch([worker, selectedServiceId, selectedDate, selectedSlot, () => store.role], saveChoice);

    // --- Page -------------------------------------------------------------
    // CSS needs to know about the booking outside this component: the menu scrolls away
    // on mobile and the cookie notice must not cover the bar with the price.
    const htmlClasses = document.documentElement.classList;
    const inProgress = computed(() => step.value !== 1 || !!selectedService.value);
    watch(inProgress, (value) => htmlClasses.toggle('booking-active', value), { immediate: true });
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
      wideQuery.addEventListener('change', onWideChange);
      if (bookableTherapists.value.length === 1) pickWorker(bookableTherapists.value[0].key);
      loadBootstrap();
    });

    onBeforeUnmount(() => {
      htmlClasses.remove('booking-open', 'booking-active');
      wideQuery.removeEventListener('change', onWideChange);
    });

    return {
      t, locale, tr, store, root, wide, booking, contact, phonesOf, phoneHref, DONE,
      step, steps, reachable, canContinue, goStep, result,
      therapists, bookableTherapists, currentTherapist, canBook, worker, pickWorker,
      services, selectedServiceId, selectedService, chooseService, passOf, activePass, openPass, closePass, keepFocusInPass,
      daysLoaded, daysLoading, daysError, retryDays, noTerm, calendarDays, calendarTitle, page, lastPage, weekdayNames,
      selectedDate, pickDay, slotsLoading, slotsError, retrySlots, searchPaused, findNextDay, starts, startGroups, selectedSlot, pickSlot,
      withMinutes, conflictText, longDate, shortDate, monthName,
      form, noteOpen, openNote, consent, needsConsent, fieldErrors, clearFieldError, submitting, errorText, submitReservation,
      userOptions, usersError, loadBootstrap, userSearch, filteredUsers, userDropdownOpen, selectedUser, fillUser, clearSelectedUser, onUserFocusOut,
    };
  },
  template: `
    <section ref="root" class="booking" :class="'booking-step-' + step">
      <div class="container-shell booking-shell">

        <!-- After sending -->
        <div v-if="step === DONE" class="booking-done">
          <span class="booking-done-icon"><i class="fa-solid" :class="result.admin ? 'fa-check' : 'fa-hourglass-half'"></i></span>
          <h1 class="booking-title" tabindex="-1">{{ result.admin ? t('reservation.doneCreated') : t('reservation.donePending') }}</h1>
          <p v-if="!result.admin">{{ tr(booking.success_message) }}</p>
          <p v-else>{{ result.name }}</p>
          <booking-summary :service="result.service" :worker="result.worker" :date="result.date" :slot="result.slot" :email="result.admin ? '' : result.email" />
          <template v-if="!result.admin">
            <p v-if="contact.address" class="booking-done-place">
              <i class="fa-solid fa-location-dot"></i>
              <a v-if="contact.maps_url" :href="contact.maps_url" target="_blank" rel="noopener" class="booking-link">{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></a>
              <span v-else>{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></span>
            </p>
            <p v-if="phonesOf(result.worker).length" class="booking-done-place">
              <i class="fa-solid fa-phone"></i>
              <span>{{ t('reservation.needChange') }}
                <a v-for="phone in phonesOf(result.worker)" :key="phone.number" :href="phoneHref(phone.number)" class="booking-link">{{ phone.number }}</a>
              </span>
            </p>
          </template>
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

          <div class="booking-layout">
            <!-- Step 1: therapist and massage -->
            <div v-if="step === 1" key="1" class="booking-panel">
              <header class="booking-intro">
                <h1 class="booking-title" tabindex="-1">{{ tr(booking.title) || t('reservation.title') }}</h1>
                <p>{{ tr(booking.subtitle) || t('reservation.subtitle') }}</p>
              </header>
              <div v-if="tr(booking.notice)" class="booking-notice" role="status">
                <i class="fa-solid fa-circle-info"></i>
                <span>{{ tr(booking.notice) }}</span>
              </div>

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
                <a v-for="phone in phonesOf('')" :key="phone.number" :href="phoneHref(phone.number)" class="btn btn-secondary-soft"><i class="fa-solid fa-phone"></i> {{ phone.label }} {{ phone.number }}</a>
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
              <h1 class="booking-title" tabindex="-1">{{ t('reservation.pickTerm') }}</h1>
              <p v-if="conflictText" class="stage-error" role="alert">{{ conflictText }}</p>

              <div v-if="daysError" class="stage-error" role="alert">
                <p>{{ t('reservation.loadFailed') }}</p>
                <button type="button" class="btn btn-secondary-soft" @click="retryDays()">{{ t('reservation.retry') }}</button>
              </div>
              <div v-else-if="!daysLoaded" class="stage-loading booking-calendar-loading" role="status">
                <span class="calendar-spinner"></span> {{ t('reservation.loadingDays') }}
              </div>

              <div v-else-if="noTerm" class="booking-empty booking-times" tabindex="-1" role="status">
                <p>{{ withMinutes('reservation.noTerm') }}</p>
                <div class="booking-calls">
                  <a v-for="phone in phonesOf(worker)" :key="phone.number" :href="phoneHref(phone.number)" class="btn btn-primary-strong"><i class="fa-solid fa-phone"></i> {{ phone.number }}</a>
                  <button type="button" class="btn btn-secondary-soft" @click="goStep(1)">{{ bookableTherapists.length > 1 ? t('reservation.otherWorker') : t('reservation.otherService') }}</button>
                </div>
              </div>

              <template v-else>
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

                <div class="booking-times" tabindex="-1">
                  <h2 v-if="selectedDate" aria-live="polite">{{ longDate(selectedDate, locale) }}</h2>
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

              <div v-if="store.isSuperuser" class="admin-customer-picker">
                <label class="field-label" for="booking-client">{{ t('reservation.selectSavedPerson') }}</label>
                <div v-if="selectedUser" class="user-selected-chip">
                  <span>{{ selectedUser.name_surname }}</span>
                  <button type="button" class="user-chip-clear" @click="clearSelectedUser()" :aria-label="t('reservation.clearSelection')">&#x2715;</button>
                </div>
                <div v-else-if="usersError" class="stage-error" role="alert">
                  <p>{{ t('reservation.loadFailed') }}</p>
                  <button type="button" class="btn btn-secondary-soft" @click="loadBootstrap()">{{ t('reservation.retry') }}</button>
                </div>
                <div v-else class="user-search-wrap" @focusout="onUserFocusOut" @keydown.esc="userDropdownOpen = false">
                  <input
                    id="booking-client"
                    v-model.trim="userSearch"
                    type="text"
                    :placeholder="t('common.search')"
                    autocomplete="off"
                    @focus="userDropdownOpen = true"
                    @input="userDropdownOpen = true"
                  />
                  <div v-if="userDropdownOpen" class="user-dropdown">
                    <button
                      v-for="option in filteredUsers"
                      :key="option.id"
                      type="button"
                      class="user-dropdown-item"
                      @mousedown.prevent
                      @click="fillUser(option)"
                    >{{ option.name_surname }}</button>
                    <div v-if="!filteredUsers.length" class="user-dropdown-empty">{{ t('reservation.noResults') }}</div>
                  </div>
                </div>
              </div>

              <form id="booking-form" novalidate @submit.prevent="submitReservation()">
                <label class="field">
                  <span>{{ t('reservation.nameSurname') }}*</span>
                  <input v-model.trim="form.name_surname" type="text" :autocomplete="store.isSuperuser ? 'off' : 'name'" aria-required="true"
                    :aria-invalid="!!fieldErrors.name_surname" aria-describedby="err-name" @input="clearFieldError('name_surname')" />
                  <small v-if="fieldErrors.name_surname" id="err-name" class="field-error">{{ fieldErrors.name_surname }}</small>
                </label>

                <div class="booking-field-pair">
                  <label class="field">
                    <span>Email{{ store.isSuperuser ? '' : '*' }}</span>
                    <input v-model.trim="form.email" type="email" :autocomplete="store.isSuperuser ? 'off' : 'email'" :aria-required="!store.isSuperuser"
                      :aria-invalid="!!fieldErrors.email" aria-describedby="err-email" @input="clearFieldError('email')" />
                    <small v-if="fieldErrors.email" id="err-email" class="field-error">{{ fieldErrors.email }}</small>
                  </label>

                  <label class="field">
                    <span>{{ t('reservation.phone') }}{{ store.isSuperuser ? '' : '*' }}</span>
                    <input v-model.trim="form.phone" type="tel" :autocomplete="store.isSuperuser ? 'off' : 'tel'" :aria-required="!store.isSuperuser"
                      :aria-invalid="!!fieldErrors.phone" aria-describedby="err-phone" @input="clearFieldError('phone')" />
                    <small v-if="fieldErrors.phone" id="err-phone" class="field-error">{{ fieldErrors.phone }}</small>
                  </label>
                </div>

                <button v-if="!noteOpen && !form.note" type="button" class="booking-link booking-note-toggle" aria-expanded="false" @click="openNote()">+ {{ t('reservation.addNote') }}</button>
                <label v-else class="field">
                  <span>{{ t('reservation.note') }}</span>
                  <textarea id="booking-note" v-model.trim="form.note" rows="3"
                    :aria-invalid="!!fieldErrors.note" aria-describedby="err-note" @input="clearFieldError('note')"></textarea>
                  <small v-if="fieldErrors.note" id="err-note" class="field-error">{{ fieldErrors.note }}</small>
                  <small class="field-count">{{ form.note.length }}/200</small>
                </label>

                <label v-if="needsConsent" class="consent-check">
                  <input type="checkbox" v-model="consent" aria-required="true" :aria-invalid="!!fieldErrors.consent" aria-describedby="err-consent" @change="clearFieldError('consent')" />
                  <span v-if="locale === 'en'">
                    I agree to the <router-link to="/obchodne-podmienky/" target="_blank">terms and booking conditions</router-link>
                    and acknowledge the <router-link to="/ochrana-osobnych-udajov/" target="_blank">privacy policy</router-link>.*
                  </span>
                  <span v-else>
                    Súhlasím s <router-link to="/obchodne-podmienky/" target="_blank">obchodnými a rezervačnými podmienkami</router-link>
                    a beriem na vedomie <router-link to="/ochrana-osobnych-udajov/" target="_blank">spracovanie osobných údajov</router-link>.*
                  </span>
                </label>
                <p v-if="fieldErrors.consent" id="err-consent" class="field-error consent-error">{{ fieldErrors.consent }}</p>

                <p class="form-helper">{{ t('reservation.formHint') }}</p>
                <template v-if="wide">
                  <p v-if="errorText" class="form-error" role="alert">{{ errorText }}</p>
                  <button type="submit" class="btn btn-primary-strong booking-submit" :disabled="submitting">
                    {{ submitting ? t('reservation.sending') : (store.isSuperuser ? t('reservation.create') : t('reservation.send')) }}
                  </button>
                </template>
              </form>
            </div>

            <aside v-if="wide" class="booking-aside glass-panel" :aria-label="t('reservation.summaryTitle')">
              <h2>{{ t('reservation.summaryTitle') }}</h2>
              <booking-summary :service="selectedService" :worker="worker" :date="selectedDate" :slot="selectedSlot" editable @change="goStep" />
              <button v-if="canContinue" type="button" class="btn btn-primary-strong wide-button" @click="goStep(step + 1)">{{ t('reservation.continue') }}</button>
            </aside>
          </div>
        </template>
      </div>

      <!-- Mobile and tablet: what is being booked, for how much, and the only main button -->
      <div v-if="!wide && step !== DONE && selectedService" class="booking-bar">
        <div class="container-shell" :class="{ stacked: step === 3 }">
          <p v-if="step === 3 && errorText" class="form-error" role="alert">{{ errorText }}</p>
          <p class="booking-bar-text">
            <strong>{{ tr(selectedService.name) }} · {{ selectedService.price }}</strong>
            <span v-if="selectedSlot">{{ worker }} · {{ shortDate(selectedDate, locale) }} {{ t('reservation.at') }} {{ selectedSlot }}</span>
            <span v-else>{{ worker }} · {{ t('reservation.pickTermShort') }}</span>
          </p>
          <button v-if="step === 3" type="submit" form="booking-form" class="btn btn-primary-strong booking-submit" :disabled="submitting">
            {{ submitting ? t('reservation.sending') : (store.isSuperuser ? t('reservation.create') : t('reservation.send')) }}
          </button>
          <button v-else-if="canContinue" type="button" class="btn btn-primary-strong" @click="goStep(step + 1)">{{ t('reservation.continue') }}</button>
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

        <span class="sm-info-badge">{{ locale === 'en' ? 'PRICE LIST' : 'CENNÍK' }}</span>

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

const { defineComponent, ref, reactive, computed, onMounted, onBeforeUnmount, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { formatDateInput, normalizeText } from '../utils/formatters.js';
import { store, tr, section } from '../store.js';

// Services, prices, therapists and pass info come from the admin panel (/sprava/sluzby).

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export const ReservationView = defineComponent({
  name: 'ReservationView',
  setup() {
    const { t, locale } = useI18n();
    const router = VueRouter.useRouter();
    const loading = ref(true);
    const worker = ref('');
    const selectedDate = ref('');
    const selectedSlot = ref('');
    const selectedServiceId = ref('');
    const availableSlots = ref([]);
    const availableDurations = ref([]);
    const userOptions = ref([]);
    const userSearch = ref('');
    const userDropdownOpen = ref(false);
    const selectedUser = ref(null);
    const smInfoOpen = ref(false);
    const calendarRoot = ref(null);
    const calendarLoading = ref(false);
    const calendarError = ref(false);
    const slotsLoading = ref(false);
    const slotsError = ref(false);
    const servicesLoading = ref(false);
    const servicesError = ref(false);
    const submitting = ref(false);
    const fieldErrors = ref({});
    const errorMessage = ref('');
    const consent = ref(false);
    const activePassId = ref('');
    const form = reactive({
      name_surname: '',
      email: '',
      phone: '',
      note: '',
    });

    const booking = computed(() => section('booking'));
    const therapists = computed(() => section('therapists', []).filter((item) => item.visible !== false || store.isSuperuser));
    const currentTherapist = computed(() => section('therapists', []).find((item) => item.key === worker.value) || null);
    const activePass = computed(() => section('passes', []).find((item) => item.id === activePassId.value && item.enabled !== false) || null);
    const needsConsent = computed(() => !store.isSuperuser && booking.value.require_consent !== false);

    let calendar = null;
    // Each new choice makes older, still running requests obsolete – a late answer
    // must not overwrite the times of the therapist / day selected meanwhile.
    let calendarRequest = 0;
    let slotsRequest = 0;
    let servicesRequest = 0;

    const filteredUsers = computed(() => {
      const query = normalizeText(userSearch.value);
      if (!query) {
        return userOptions.value;
      }
      return userOptions.value.filter((option) => normalizeText(option.name_surname).includes(query));
    });

    const availableServices = computed(() => {
      if (!worker.value) {
        return [];
      }
      return section('services', [])
        .filter((service) => service.active !== false && (service.workers || []).includes(worker.value))
        .filter((service) => availableDurations.value.includes(Number(service.duration)))
        .map((service) => ({ ...service, duration: Number(service.duration), backendName: service.backend_name }));
    });

    const selectedService = computed(() => availableServices.value.find((service) => service.id === selectedServiceId.value) || null);

    const currentStep = computed(() => {
      if (!worker.value) return 1;
      if (!selectedDate.value) return 2;
      if (!selectedSlot.value) return 3;
      if (!selectedService.value) return 4;
      return 5;
    });

    const stepLabels = computed(() => [
      t('reservation.pickWorker'),
      t('reservation.pickDate'),
      t('reservation.pickTime'),
      t('reservation.pickService'),
      t('reservation.details'),
    ]);

    const slotGroups = computed(() => {
      const hour = (slot) => Number(String(slot).split(':')[0]);
      return [
        { key: 'morning', slots: availableSlots.value.filter((slot) => hour(slot) < 12) },
        { key: 'afternoon', slots: availableSlots.value.filter((slot) => hour(slot) >= 12 && hour(slot) < 17) },
        { key: 'evening', slots: availableSlots.value.filter((slot) => hour(slot) >= 17) },
      ].filter((group) => group.slots.length);
    });

    function resetAfterWorker() {
      slotsRequest += 1;
      slotsLoading.value = false;
      slotsError.value = false;
      selectedDate.value = '';
      availableSlots.value = [];
      resetAfterDate();
    }

    function resetAfterDate() {
      servicesRequest += 1;
      servicesLoading.value = false;
      servicesError.value = false;
      selectedSlot.value = '';
      selectedServiceId.value = '';
      availableDurations.value = [];
      errorMessage.value = '';
    }

    async function loadBootstrap() {
      loading.value = true;
      try {
        const data = await fetchJSON('/api/reservation-bootstrap/');
        userOptions.value = data.user_options || [];
        form.name_surname = data.prefill?.name_surname || '';
        form.email = data.prefill?.email || '';
        form.phone = data.prefill?.phone || '';
      } catch (error) {
        // Only the prefilled contact details are missing – booking still works.
      } finally {
        loading.value = false;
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

    function onUserSearchBlur() {
      setTimeout(() => { userDropdownOpen.value = false; }, 150);
    }

    async function refreshCalendarEvents() {
      if (!worker.value || !calendar) {
        return;
      }

      calendarRequest += 1;
      const request = calendarRequest;
      calendarLoading.value = true;
      calendarError.value = false;
      try {
        const response = await fetchJSON(`/check_available_slots_ahead/${worker.value}/`);
        if (request !== calendarRequest || !calendar) return;
        calendar.removeAllEvents();
        const isMobile = window.innerWidth < 640;
        const events = (response.events || []).map((event) => ({
          ...event,
          title: isMobile
            ? String(event.extendedProps?.available_count || '')
            : (locale.value === 'en' ? event.extendedProps?.title_en : event.extendedProps?.title_sk) || event.title,
        }));
        calendar.addEventSource(events);
        markDisabledDays();
      } catch (error) {
        if (request !== calendarRequest || !calendar) return;
        calendar.removeAllEvents();
        markDisabledDays();
        calendarError.value = true;
      } finally {
        if (request === calendarRequest) calendarLoading.value = false;
      }
    }

    function markDisabledDays() {
      if (!calendarRoot.value || !calendar) {
        return;
      }

      const dayCells = calendarRoot.value.querySelectorAll('.fc-daygrid-day');
      dayCells.forEach((cell) => {
        const date = cell.getAttribute('data-date');
        const hasEvent = calendar.getEvents().some((event) => {
          const eventDate = event.startStr.split('T')[0];
          return eventDate === date;
        });

        cell.classList.toggle('calendar-disabled-day', !hasEvent);
      });
    }

    function markSelectedDay() {
      if (!calendarRoot.value) return;
      calendarRoot.value.querySelectorAll('.calendar-selected-day').forEach(el => el.classList.remove('calendar-selected-day'));
      if (selectedDate.value) {
        const cell = calendarRoot.value.querySelector(`[data-date="${selectedDate.value}"]`);
        if (cell) cell.classList.add('calendar-selected-day');
      }
    }

    function scrollToNext(refId) {
      const el = document.getElementById(refId);
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY - 116;
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      window.scrollTo({ top, behavior: calm ? 'auto' : 'smooth' });
    }

    async function pickWorker(value) {
      worker.value = value;
      resetAfterWorker();
      markSelectedDay();
      if (calendar) {
        await refreshCalendarEvents();
      }
      // DOM update for v-if="worker" section is async — watch calendarRoot handles init
      await nextTick();
      scrollToNext('res-step-date');
    }

    async function pickDate(rawDate) {
      selectedDate.value = rawDate;
      availableSlots.value = [];
      resetAfterDate();
      markSelectedDay();
      slotsRequest += 1;
      const request = slotsRequest;
      slotsLoading.value = true;
      slotsError.value = false;
      try {
        const response = await fetchJSON('/check_available_slots/', {
          method: 'POST',
          body: JSON.stringify({
            worker: worker.value,
            selectedDate: rawDate,
          }),
        });
        if (request !== slotsRequest) return;
        availableSlots.value = response.available_slots || [];
      } catch (error) {
        if (request !== slotsRequest) return;
        slotsError.value = true;
      }
      slotsLoading.value = false;
      await nextTick();
      scrollToNext('res-step-time');
    }

    async function pickSlot(slot) {
      selectedSlot.value = slot;
      selectedServiceId.value = '';
      availableDurations.value = [];
      servicesRequest += 1;
      const request = servicesRequest;
      servicesLoading.value = true;
      servicesError.value = false;
      try {
        const response = await fetchJSON(`/check_available_durations/${worker.value}/`, {
          method: 'POST',
          body: JSON.stringify({
            pickedDateGeneralData: selectedDate.value,
            timeSlot: slot,
          }),
        });
        if (request !== servicesRequest) return;
        availableDurations.value = response.available_durations || [];
      } catch (error) {
        if (request !== servicesRequest) return;
        servicesError.value = true;
      }
      servicesLoading.value = false;
      await nextTick();
      scrollToNext('res-step-service');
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
      const el = document.querySelector('#res-step-details [aria-invalid="true"]');
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'center' });
    }

    async function submitReservation() {
      if (submitting.value || !selectedService.value) return;

      errorMessage.value = '';
      fieldErrors.value = validateForm();
      if (Object.keys(fieldErrors.value).length) {
        await nextTick();
        focusFirstError();
        return;
      }

      const summaryRows = [
        [t('admin.date'), formatDateInput(selectedDate.value)],
        [t('admin.time'), selectedSlot.value],
        [t('admin.service'), `${tr(selectedService.value.name)} - ${selectedService.value.price}`],
        [t('reservation.nameSurname'), form.name_surname],
        ['Email', form.email || '-'],
        [t('reservation.phone'), form.phone || '-'],
        [t('reservation.worker'), worker.value],
      ];

      const result = await window.Swal.fire({
        title: t('reservation.summary'),
        html: `
          <div class="summary-list">
            ${summaryRows.map(([label, value]) => `<div class="summary-row"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(value)}</span></div>`).join('')}
          </div>
        `,
        showCancelButton: true,
        confirmButtonText: t('common.confirm'),
        cancelButtonText: t('common.cancel'),
        confirmButtonColor: '#0f7e7a',
      });

      if (!result.isConfirmed) {
        return;
      }

      submitting.value = true;
      try {
        const response = await fetchJSON('/create_reservation/', {
          method: 'POST',
          body: JSON.stringify({
            massageName: selectedService.value.backendName,
            selectedDate: selectedDate.value,
            worker: worker.value,
            duration: selectedService.value.duration,
            timeSlot: selectedSlot.value,
            nameSurname: form.name_surname,
            email: form.email,
            phone: form.phone,
            note: form.note,
            consent: needsConsent.value ? consent.value : undefined,
          }),
        });

        const successText = !store.isSuperuser ? tr(booking.value.success_message) : '';
        await window.Swal.fire({
          icon: 'success',
          title: localizedBackendMessage(response, store.language, t('reservation.success')),
          text: successText || undefined,
          confirmButtonColor: '#0f7e7a',
        });

        router.push('/');
      } catch (error) {
        const message = localizedBackendMessage(error.data, store.language, t('reservation.failed'));
        errorMessage.value = message;
        await window.Swal.fire({
          icon: 'error',
          title: message,
          confirmButtonColor: '#0f7e7a',
        });
        // Somebody was faster – offer the current free times, keep the filled form.
        if (error.data?.error_code === 'TIME_SLOT_TAKEN') {
          refreshCalendarEvents();
          await pickDate(selectedDate.value);
        }
      } finally {
        submitting.value = false;
      }
    }

    function initializeCalendar() {
      if (!calendarRoot.value) {
        return;
      }

      calendar = new window.FullCalendar.Calendar(calendarRoot.value, {
        initialView: 'dayGridMonth',
        firstDay: 1,
        locale: store.language === 'sk' ? 'sk' : 'en',
        height: 'auto',
        // Free days can be reached and chosen with the keyboard (Tab + Enter).
        eventInteractive: true,
        eventDidMount: (info) => {
          const { title_sk: titleSk, title_en: titleEn } = info.event.extendedProps;
          const title = (store.language === 'en' ? titleEn : titleSk) || info.event.title;
          info.el.setAttribute('aria-label', `${formatDateInput(info.event.startStr)}: ${title}`);
        },
        // Re-apply the disabled/selected day styling whenever the visible range
        // changes (e.g. navigating to the next month), not only when events load.
        datesSet: () => {
          markDisabledDays();
          markSelectedDay();
        },
        dateClick: async (info) => {
          const clickedDate = new Date(info.dateStr);
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          if (clickedDate < today) {
            return;
          }

          const hasEvent = calendar.getEvents().some((event) => event.startStr.split('T')[0] === info.dateStr);
          if (!hasEvent) {
            return;
          }

          await pickDate(info.dateStr);
        },
        eventClick: async (info) => {
          const rawDate = info.event.startStr.split('T')[0];
          await pickDate(rawDate);
        },
      });

      calendar.render();
    }

    watch(() => store.language, async (language) => {
      if (calendar) {
        calendar.setOption('locale', language);
        await refreshCalendarEvents();
      }
    });

    // C1 FIX: Watch the calendarRoot ref — FullCalendar initializes as soon as the
    // DOM element actually mounts (after v-if="worker" renders), not before.
    watch(calendarRoot, (el) => {
      if (el && !calendar) {
        initializeCalendar();
        refreshCalendarEvents();
      }
    });

    onMounted(async () => {
      await loadBootstrap();
    });

    onBeforeUnmount(() => {
      if (calendar) {
        calendar.destroy();
        calendar = null;
      }
    });

    function chooseService(service) {
      selectedServiceId.value = service.id;
      if (service.pass_id && section('passes', []).some((item) => item.id === service.pass_id && item.enabled !== false)) {
        activePassId.value = service.pass_id;
        smInfoOpen.value = true;
      } else {
        nextTick(() => scrollToNext('res-step-details'));
      }
    }

    function closePass() {
      smInfoOpen.value = false;
      nextTick(() => scrollToNext('res-step-details'));
    }

    return {
      store,
      tr,
      booking,
      therapists,
      currentTherapist,
      activePass,
      needsConsent,
      consent,
      chooseService,
      closePass,
      loading,
      worker,
      selectedDate,
      selectedSlot,
      selectedServiceId,
      availableSlots,
      slotGroups,
      slotsLoading,
      slotsError,
      availableServices,
      servicesLoading,
      servicesError,
      userOptions,
      userSearch,
      filteredUsers,
      userDropdownOpen,
      selectedUser,
      smInfoOpen,
      form,
      errorMessage,
      fieldErrors,
      clearFieldError,
      submitting,
      currentStep,
      stepLabels,
      calendarRoot,
      calendarLoading,
      calendarError,
      refreshCalendarEvents,
      pickWorker,
      pickDate,
      pickSlot,
      markSelectedDay,
      scrollToNext,
      fillUser,
      clearSelectedUser,
      onUserSearchBlur,
      submitReservation,
      t,
      locale,
    };
  },
  template: `
    <section class="page-section">
      <div class="container-shell reservation-shell">
        <div class="reservation-header">
          <h1>{{ tr(booking.title) || t('reservation.title') }}</h1>
          <p>{{ tr(booking.subtitle) || t('reservation.subtitle') }}</p>
        </div>
        <div v-if="tr(booking.notice)" class="booking-notice" role="status">
          <i class="fa-solid fa-circle-info"></i>
          <span>{{ tr(booking.notice) }}</span>
        </div>

        <div v-if="loading" class="glass-panel centered-copy">{{ t('common.loading') }}</div>

        <template v-else>
          <div class="step-progress">
            <div
              v-for="step in 5"
              :key="step"
              class="step-pip"
              :class="{ active: currentStep >= step, done: currentStep > step }"
            >
              <span class="step-pip-dot"></span>
              <span class="step-pip-label">{{ stepLabels[step - 1] }}</span>
            </div>
          </div>

          <p class="step-current" aria-live="polite">
            <strong>{{ t('reservation.step') }} {{ currentStep }}/5</strong> {{ stepLabels[currentStep - 1] }}
          </p>

          <div class="reservation-column">
            <article class="glass-panel reservation-stage">
              <h2>{{ t('reservation.pickWorker') }}</h2>
              <div class="worker-grid">
                <button
                  v-for="therapist in therapists"
                  :key="therapist.key"
                  type="button"
                  class="worker-card"
                  :aria-pressed="worker === therapist.key"
                  :class="{ active: worker === therapist.key, disabled: therapist.booking_enabled === false && !store.isSuperuser }"
                  :disabled="therapist.booking_enabled === false && !store.isSuperuser"
                  @click="pickWorker(therapist.key)"
                >
                  <img :src="therapist.photo_small || therapist.photo" :alt="therapist.key" />
                  <strong>{{ therapist.key }}</strong>
                  <small v-if="therapist.booking_enabled === false" class="worker-card-note">
                    {{ locale === 'en' ? 'Online booking unavailable' : 'Online rezervácia nedostupná' }}
                  </small>
                </button>
              </div>
              <p v-if="currentTherapist && tr(currentTherapist.booking_note)" class="booking-notice booking-notice-inline">
                <i class="fa-solid fa-circle-info"></i> <span>{{ tr(currentTherapist.booking_note) }}</span>
              </p>
            </article>

            <article class="glass-panel reservation-stage" v-if="worker" id="res-step-date">
              <h2>{{ t('reservation.pickDate') }}</h2>
              <div class="booking-calendar-wrap" :class="{ loading: calendarLoading }">
                <div ref="calendarRoot" class="calendar-shell booking-calendar"></div>
                <div v-if="calendarLoading" class="calendar-loading-overlay" aria-live="polite" aria-busy="true">
                  <div class="calendar-loading-box">
                    <span class="calendar-spinner"></span>
                    <strong>{{ t('common.loading') }}</strong>
                    <span>{{ locale === 'sk' ? 'Načítavajú sa voľné termíny...' : 'Loading available dates...' }}</span>
                  </div>
                </div>
              </div>
              <div v-if="calendarError" class="stage-error" role="alert">
                <p>{{ t('reservation.loadFailed') }}</p>
                <button type="button" class="btn btn-secondary-soft" @click="refreshCalendarEvents()">{{ t('reservation.retry') }}</button>
              </div>
              <p v-else class="calendar-hint">{{ t('reservation.calendarHint') }}</p>
              <div v-if="selectedDate" class="selection-pill">{{ formatDateInput(selectedDate) }}</div>
            </article>

            <article class="glass-panel reservation-stage" v-if="selectedDate" id="res-step-time">
              <h2>{{ t('reservation.pickTime') }}</h2>
              <div v-if="slotsLoading" class="stage-loading" role="status">
                <span class="calendar-spinner"></span> {{ t('reservation.loadingSlots') }}
              </div>
              <div v-else-if="slotsError" class="stage-error" role="alert">
                <p>{{ t('reservation.loadFailed') }}</p>
                <button type="button" class="btn btn-secondary-soft" @click="pickDate(selectedDate)">{{ t('reservation.retry') }}</button>
              </div>
              <template v-else-if="slotGroups.length">
                <div v-for="group in slotGroups" :key="group.key" class="slot-group" role="group" :aria-label="t('reservation.' + group.key)">
                  <h3>{{ t('reservation.' + group.key) }}</h3>
                  <div class="slot-grid">
                    <button
                      v-for="slot in group.slots"
                      :key="slot"
                      type="button"
                      class="slot-button"
                      :class="{ active: selectedSlot === slot }"
                      :aria-pressed="selectedSlot === slot"
                      @click="pickSlot(slot)"
                    >
                      {{ slot }}
                    </button>
                  </div>
                </div>
              </template>
              <p v-else class="centered-copy">{{ t('reservation.noSlots') }}</p>
            </article>

            <article class="glass-panel reservation-stage" v-if="selectedSlot" id="res-step-service">
              <h2>{{ t('reservation.pickService') }}</h2>
              <div v-if="servicesLoading" class="stage-loading" role="status">
                <span class="calendar-spinner"></span> {{ t('reservation.loadingServices') }}
              </div>
              <div v-else-if="servicesError" class="stage-error" role="alert">
                <p>{{ t('reservation.loadFailed') }}</p>
                <button type="button" class="btn btn-secondary-soft" @click="pickSlot(selectedSlot)">{{ t('reservation.retry') }}</button>
              </div>
              <p v-else-if="!availableServices.length" class="centered-copy">{{ t('reservation.noServices') }}</p>
              <div v-else class="service-grid">
                <button
                  v-for="service in availableServices"
                  :key="service.id"
                  type="button"
                  class="service-card"
                  :class="{ active: selectedServiceId === service.id }"
                  :aria-pressed="selectedServiceId === service.id"
                  @click="chooseService(service)"
                >
                  <strong>{{ tr(service.name) }}</strong>
                  <span>{{ service.price }}</span>
                </button>
              </div>
            </article>

            <article class="glass-panel reservation-stage" v-if="currentStep === 5" id="res-step-details">
              <h2>{{ t('reservation.details') }}</h2>

              <div v-if="store.isSuperuser" class="admin-customer-picker">
                <span class="field-label">{{ t('reservation.selectSavedPerson') }}</span>

                <!-- Selected chip -->
                <div v-if="selectedUser" class="user-selected-chip">
                  <span>{{ selectedUser.name_surname }}</span>
                  <button type="button" class="user-chip-clear" @click="clearSelectedUser()" :aria-label="t('reservation.clearSelection')">&#x2715;</button>
                </div>

                <!-- Dropdown search (shown when no user selected) -->
                <div v-else class="user-search-wrap">
                  <input
                    v-model.trim="userSearch"
                    type="text"
                    :placeholder="t('common.search')"
                    autocomplete="off"
                    @focus="userDropdownOpen = true"
                    @input="userDropdownOpen = true"
                    @blur="onUserSearchBlur()"
                  />
                  <div v-if="userDropdownOpen" class="user-dropdown">
                    <button
                      v-for="option in filteredUsers"
                      :key="option.id"
                      type="button"
                      class="user-dropdown-item"
                      @mousedown.prevent="fillUser(option)"
                    >{{ option.name_surname }}</button>
                    <div v-if="userSearch && !filteredUsers.length" class="user-dropdown-empty">
                      {{ t('reservation.noResults') }}
                    </div>
                  </div>
                </div>
              </div>

              <form novalidate @submit.prevent="submitReservation()">
              <label class="field">
                <span>{{ t('reservation.nameSurname') }}*</span>
                <input v-model.trim="form.name_surname" type="text" :autocomplete="store.isSuperuser ? 'off' : 'name'"
                  :aria-invalid="!!fieldErrors.name_surname" aria-describedby="err-name" @input="clearFieldError('name_surname')" />
                <small v-if="fieldErrors.name_surname" id="err-name" class="field-error">{{ fieldErrors.name_surname }}</small>
              </label>

              <label class="field">
                <span>Email<span v-if="!store.isSuperuser">*</span></span>
                <input v-model.trim="form.email" type="email" :autocomplete="store.isSuperuser ? 'off' : 'email'"
                  :aria-invalid="!!fieldErrors.email" aria-describedby="err-email" @input="clearFieldError('email')" />
                <small v-if="fieldErrors.email" id="err-email" class="field-error">{{ fieldErrors.email }}</small>
              </label>

              <label class="field">
                <span>{{ t('reservation.phone') }}<span v-if="!store.isSuperuser">*</span></span>
                <input v-model.trim="form.phone" type="tel" :autocomplete="store.isSuperuser ? 'off' : 'tel'"
                  :aria-invalid="!!fieldErrors.phone" aria-describedby="err-phone" @input="clearFieldError('phone')" />
                <small v-if="fieldErrors.phone" id="err-phone" class="field-error">{{ fieldErrors.phone }}</small>
              </label>

              <label class="field">
                <span>{{ t('reservation.note') }}</span>
                <textarea v-model.trim="form.note" rows="3"
                  :aria-invalid="!!fieldErrors.note" aria-describedby="err-note" @input="clearFieldError('note')"></textarea>
                <small v-if="fieldErrors.note" id="err-note" class="field-error">{{ fieldErrors.note }}</small>
                <small class="field-count">{{ form.note.length }}/200</small>
              </label>

              <label v-if="needsConsent" class="consent-check">
                <input type="checkbox" v-model="consent" :aria-invalid="!!fieldErrors.consent" aria-describedby="err-consent" @change="clearFieldError('consent')" />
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
              <p v-if="errorMessage" class="form-error" role="alert">{{ errorMessage }}</p>

              <button type="submit" class="btn btn-primary-strong wide-button booking-submit" :disabled="submitting">
                {{ submitting ? t('reservation.sending') : t('reservation.finish') }}
              </button>
              </form>
            </article>
          </div>
        </template>
      </div>
    </section>

    <!-- Pass (permanentka) info modal – content from the admin panel -->
    <div v-if="smInfoOpen && activePass" class="modal-shell" @click.self="closePass()">
      <div class="modal-card sm-info-card">
        <button type="button" class="modal-close" @click="closePass()" :aria-label="t('common.close')">
          <i class="fa-solid fa-xmark"></i>
        </button>

        <div class="sm-info-icon">
          <i class="fa-solid" :class="activePass.icon || 'fa-ticket'"></i>
        </div>

        <h2 class="sm-info-title">{{ tr(activePass.title) }}</h2>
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
  methods: {
    formatDateInput,
  },
});

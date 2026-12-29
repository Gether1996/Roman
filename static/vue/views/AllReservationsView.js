const { computed, defineComponent, nextTick, reactive, ref, onBeforeUnmount, onMounted, watch } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { searchedMassages, store, storedMassage } from '../store.js';
import { askCancelMessage, tellRefused, tellResult } from '../utils/approval.js';
import { dateTime, isoOf, longDate, plainDate, shortDate, typedDate } from '../utils/dates.js';
import { escapeHtml, phoneHref } from '../utils/formatters.js';
import { LoadFailed } from '../components/LoadFailed.js';

// Stored in Slovak, so the values stay whatever the language of the page is; only the text is translated
const STATUSES = [
  ['', 'admin.all'], ['Čaká sa schválenie', 'admin.pending'], ['Schválená', 'admin.approved'], ['Zrušená', 'admin.cancelledLabel'],
  ['Zrušená zákazníkom', 'admin.cancelledByClient'], ['Zrušená Masérom', 'admin.cancelledByTherapist'],
];

export const AllReservationsView = defineComponent({
  name: 'AllReservationsView',
  components: { LoadFailed },
  setup() {
    const { t, locale } = useI18n();
    const { query: asked } = VueRouter.useRoute(); // ?when=past or ?date=2026-10-20 from the calendar
    const loading = ref(true);
    const failed = ref(false);
    const reservations = ref([]);
    const pagination = reactive({
      current_page: 1,
      total_pages: 1,
      total_files: 0,
      files_per_page: 10,
    });
    const filters = reactive({
      name_surname: '',
      email: '',
      phone_number: '',
      date: /^\d{4}-\d{2}-\d{2}$/.test(asked.date || '') ? asked.date.split('-').reverse().join('.') : '',
      slot: '',
      type: '',
      worker: '',
      created_at: '',
      special_request: '',
      status: '',
    });
    const when = ref(filters.date ? 'all' : asked.when === 'past' ? 'past' : 'upcoming');
    const waiting = reactive({ count: 0, latest: [] }); // what waits for approval, whatever is shown below
    // From the nearest one; only the past and everything together starts with the latest one
    const order = computed(() => (when.value === 'past' || (when.value === 'all' && !filters.date) ? 'desc' : 'asc'));
    let debounceTimer = null;
    let lastLoad = 0;

    // The table with all its columns needs a wide screen; phones and tablets get cards.
    const cardsQuery = window.matchMedia('(max-width: 1240px)');
    const asCards = ref(cardsQuery.matches);
    const phoneQuery = window.matchMedia('(max-width: 640px)');
    const onPhone = ref(phoneQuery.matches);
    const onWidthChange = () => {
      const long = asCards.value;
      asCards.value = cardsQuery.matches;
      onPhone.value = phoneQuery.matches;
      if (long !== asCards.value) loadReservations(1); // cards have shorter pages
    };
    const opened = reactive(new Set()); // reservations with everything shown (card on a phone, note in the table)
    const toggle = (id) => (opened.has(id) ? opened.delete(id) : opened.add(id));
    const filtersOpen = ref(false);
    const resultsTop = ref(null);
    const isFiltered = computed(() => Object.values(filters).some(Boolean));
    const hiddenFilters = computed(() => Object.entries(filters)
      .filter(([key, value]) => value && key !== 'name_surname' && (onPhone.value || key !== 'date')).length);
    // The filter itself stays a text (also "12.2026" finds something), the picker needs YYYY-MM-DD.
    const pickedDate = computed(() => {
      const match = filters.date.match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
      return match ? `${match[3]}-${match[2]}-${match[1]}` : '';
    });

    async function loadReservations(page = pagination.current_page) {
      if (!store.isSuperuser) {
        loading.value = false;
        return;
      }

      loading.value = true;
      lastLoad += 1;
      const thisLoad = lastLoad;
      const query = new URLSearchParams({
        ...filters,
        page: String(page),
        when: when.value,
        order: order.value,
        ...(asCards.value ? { max_per_page: '20' } : {}),
      });
      query.set('date', typedDate(filters.date));
      query.delete('type');
      searchedMassages(filters.type).forEach((name) => query.append('type', name));

      try {
        const data = await fetchJSON(`/get_all_reservations_data/?${query.toString()}`);
        if (thisLoad !== lastLoad) return; // a newer choice is on its way
        reservations.value = data.reservations || [];
        Object.assign(pagination, data.pagination || {});
        Object.assign(waiting, data.waiting || {});
        failed.value = false;
      } catch (error) {
        if (thisLoad !== lastLoad) return;
        failed.value = true; // the old rows would belong to another filter
        store.checkAccess(error);
      } finally {
        if (thisLoad === lastLoad) loading.value = false;
      }
    }

    function queueReload() {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => loadReservations(1), 250);
    }

    function setWhen(value) {
      when.value = value;
      loadReservations(1);
    }

    function showWaiting() {
      when.value = 'upcoming';
      filters.status = 'Čaká sa schválenie';
    }

    function quickDate(mode) {
      const date = new Date();
      if (mode === 'tomorrow') {
        date.setDate(date.getDate() + 1);
      }
      const day = String(date.getDate()).padStart(2, '0');
      const month = String(date.getMonth() + 1).padStart(2, '0');
      return `${day}.${month}.${date.getFullYear()}`;
    }

    function setQuickDate(mode) {
      filters.date = quickDate(mode);
      loadReservations(1);
    }

    function pickDate(event) {
      const [year, month, day] = event.target.value.split('-');
      filters.date = day ? `${day}.${month}.${year}` : '';
    }

    function openDatePicker(event) {
      try { event.target.showPicker(); } catch (error) { /* the browser opens it by itself */ }
    }

    function clearFilters() {
      Object.keys(filters).forEach((key) => { filters[key] = ''; });
      when.value = 'upcoming';
      loadReservations(1);
    }

    async function goToPage(page) {
      await loadReservations(page);
      if (asCards.value) {
        await nextTick();
        resultsTop.value?.scrollIntoView({ block: 'start' });
      }
    }

    // "st 30. 12." – the year only when it could be mistaken
    const weekday = (reservation) => shortDate(isoOf(reservation.date), locale.value).split(' ')[0];
    const fullDay = (reservation) => plainDate(isoOf(reservation.date), locale.value);
    const shortDay = (reservation) => (Math.abs(new Date(isoOf(reservation.date)) - new Date()) > 300 * 86400000
      ? `${weekday(reservation)} ${fullDay(reservation)}` : shortDate(isoOf(reservation.date), locale.value));
    const created = (reservation) => dateTime(isoOf(reservation.created_at), locale.value);
    const massage = (reservation) => storedMassage(reservation.massage_name) || '–';

    const hours = (reservation) => reservation.slot.replace('-', ' – ');
    const noteLength = (r) => r.special_request.length + r.personal_note.length + r.cancellation_reason.length;

    const describe = (reservation) => `${reservation.name_surname}, ${longDate(isoOf(reservation.date), locale.value)}, ${hours(reservation)}`;

    async function showFailure(error) {
      loadReservations(pagination.current_page);
      await tellRefused(t, error);
    }

    async function promptDeactivate(reservation) {
      const note = await askCancelMessage(t, describe(reservation), reservation.email);
      if (note === null) return;

      try {
        const response = await fetchJSON('/deactivate_reservation_by_admin/', {
          method: 'DELETE',
          body: JSON.stringify({ id: reservation.id, note }),
        });
        loadReservations(pagination.current_page);
        tellResult(t, 'cancelled', response, { phone: reservation.phone_number, email: reservation.email });
      } catch (error) {
        showFailure(error);
      }
    }

    async function promptApprove(reservation) {
      const result = await window.Swal.fire({
        title: t('admin.approveConfirm'),
        text: describe(reservation),
        showCancelButton: true,
        confirmButtonText: t('admin.approve'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#0f7e7a',
      });

      if (!result.isConfirmed) {
        return;
      }

      try {
        const response = await fetchJSON('/approve_reservation/', {
          method: 'POST',
          body: JSON.stringify({ id: reservation.id }),
        });
        loadReservations(pagination.current_page);
        tellResult(t, 'approved', response, { phone: reservation.phone_number, email: reservation.email });
      } catch (error) {
        showFailure(error);
      }
    }

    async function promptDelete(reservation) {
      const result = await window.Swal.fire({
        title: t('admin.deleteConfirm'),
        text: describe(reservation),
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: t('common.delete'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#b83b5e',
      });

      if (!result.isConfirmed) {
        return;
      }

      try {
        const response = await fetchJSON('/delete_reservation/', {
          method: 'DELETE',
          body: JSON.stringify({ id: reservation.id }),
        });
        if (response.status !== 'success') throw Object.assign(new Error('Refused'), { data: response });
        loadReservations(pagination.current_page);
      } catch (error) {
        showFailure(error);
      }
    }

    async function promptNote(reservation) {
      const result = await window.Swal.fire({
        title: t('admin.addNoteFull'),
        input: 'textarea',
        inputValue: reservation.personal_note || '',
        showLoaderOnConfirm: true,
        // The window stays open with the text until it is saved
        preConfirm: (note) => fetchJSON('/add_personal_note/', { method: 'POST', body: JSON.stringify({ id: reservation.id, note: note || '' }) })
          .then((response) => { if (response.status !== 'success') throw Object.assign(new Error('Refused'), { data: response }); })
          .catch((error) => window.Swal.showValidationMessage(localizedBackendMessage(error.data, store.language, t('admin.noteFailed')))),
        showCancelButton: true,
        confirmButtonText: t('common.save'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#0f7e7a',
      });

      if (result.isConfirmed) loadReservations(pagination.current_page);
    }

    async function promptResend(reservation) {
      if (!reservation.email) {
        window.Swal.fire({ icon: 'info', title: t('admin.resendNoEmail'), confirmButtonText: t('common.close'), confirmButtonColor: '#0f7e7a' });
        return;
      }
      const result = await window.Swal.fire({
        title: t('admin.resend'),
        html: `${t('admin.resendConfirm')}<br><strong>${escapeHtml(reservation.email)}</strong>`,
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: t('common.confirm'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#0f7e7a',
      });
      if (!result.isConfirmed) {
        return;
      }
      try {
        const response = await fetchJSON('/resend_confirmation/', {
          method: 'POST',
          body: JSON.stringify({ id: reservation.id }),
        });
        window.Swal.fire({
          icon: 'success',
          title: localizedBackendMessage(response, store.language, t('common.confirm')),
          confirmButtonText: t('common.close'),
          confirmButtonColor: '#0f7e7a',
        });
      } catch (error) {
        showFailure(error);
      }
    }

    function isCancelledRes(r) {
      return !!r.cancellation_reason || (typeof r.status === 'string' && r.status.startsWith('Zrušená'));
    }

    function resStatusClass(r) {
      if (isCancelledRes(r)) return 'status-cancelled';
      if (r.status === 'Schválená') return 'status-ok';
      return 'status-pending';
    }

    // What is over is not approved or cancelled here any more (the same as in the calendar), its state can be corrected in the detail.
    const isWaiting = (r) => resStatusClass(r) === 'status-pending' && !r.is_past;
    const canCancel = (r) => !isCancelledRes(r) && !r.is_past;
    // The e-mail says "confirmed", so only an approved reservation can get it.
    const canResend = (r) => resStatusClass(r) === 'status-ok' && !r.is_past;
    const nextTerm = (r) => (resStatusClass(r) === 'status-ok' || (r.is_past && !isCancelledRes(r)) ? { path: '/sprava/rezervacie/nova', query: { po: r.id } } : null);

    function resStatusLabel(r) {
      if (isCancelledRes(r)) return t('admin.cancelledLabel');
      if (r.status === 'Schválená') return t('admin.approved');
      if (r.status === 'Čaká sa schválenie') return t('admin.pending');
      return r.status;
    }

    async function saveFilesPerPage(value) {
      try {
        await fetchJSON('/save_settings/', {
          method: 'POST',
          body: JSON.stringify({ files_per_page: value }),
        });
        loadReservations(1);
      } catch (error) {
        showFailure(error);
      }
    }

    watch(filters, queueReload, { deep: true });
    // One day is shown whole, also what is over or cancelled
    watch(() => !!filters.date, (picked) => { when.value = picked ? 'all' : 'upcoming'; });
    watch(() => store.isSuperuser, () => loadReservations(1)); // signed in here, e.g. after a link from an e-mail
    onMounted(() => {
      cardsQuery.addEventListener('change', onWidthChange);
      phoneQuery.addEventListener('change', onWidthChange);
      loadReservations(1);
    });
    onBeforeUnmount(() => {
      cardsQuery.removeEventListener('change', onWidthChange);
      phoneQuery.removeEventListener('change', onWidthChange);
    });

    return {
      STATUSES,
      store,
      loading,
      failed,
      reservations,
      pagination,
      filters,
      when,
      setWhen,
      waiting,
      showWaiting,
      opened,
      toggle,
      shortDay,
      hours,
      noteLength,
      asCards,
      onPhone,
      filtersOpen,
      resultsTop,
      isFiltered,
      hiddenFilters,
      pickedDate,
      pickDate,
      openDatePicker,
      quickDate,
      setQuickDate,
      clearFilters,
      goToPage,
      weekday,
      fullDay,
      created,
      massage,
      phoneHref,
      isCancelledRes,
      describe,
      loadReservations,
      promptDeactivate,
      promptApprove,
      promptDelete,
      promptNote,
      promptResend,
      saveFilesPerPage,
      resStatusClass,
      isWaiting,
      canCancel,
      canResend,
      nextTerm,
      resStatusLabel,
      t,
    };
  },
  template: `
    <section class="page-section container-shell page-section-wide reservations-page">
      <div class="section-header admin-header">
        <span class="section-kicker">Admin</span>
        <h1>{{ t('admin.reservationsTitle') }}</h1>
      </div>

      <div v-if="!store.isSuperuser" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <button v-if="!store.isAuthenticated" type="button" class="btn btn-primary-strong" @click="store.openAuth('login')">{{ t('nav.login') }}</button>
        <router-link v-else class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <template v-else>

        <!-- What waits for approval, the last one first: the e-mail about a new reservation leads here -->
        <div v-if="waiting.count && !isFiltered && !failed" class="glass-panel res-waiting">
          <div class="res-waiting-head">
            <h2>{{ t('admin.waitingTitle') }} <span class="res-filter-count">{{ waiting.count }}</span></h2>
            <button v-if="waiting.count > waiting.latest.length" type="button" class="booking-link" @click="showWaiting">{{ t('admin.showAll') }}</button>
          </div>
          <ul>
            <li v-for="r in waiting.latest" :key="r.id">
              <router-link :to="'/sprava/rezervacie/' + r.id" :title="t('admin.openDetail')">
                <strong>{{ r.name_surname }}</strong>
                <span>{{ shortDay(r) }} {{ hours(r) }} · {{ r.worker }}</span>
              </router-link>
              <button type="button" class="btn btn-primary-strong" :aria-label="t('admin.approve') + ': ' + describe(r)" @click="promptApprove(r)">{{ t('admin.approve') }}</button>
            </li>
          </ul>
        </div>

        <div class="res-when" role="group" :aria-label="t('admin.date')">
          <button v-for="[key, label] in [['upcoming', 'admin.upcoming'], ['past', 'admin.past'], ['all', 'admin.all']]" :key="key" type="button" :aria-pressed="when === key" @click="setWhen(key)">{{ t(label) }}</button>
        </div>

        <!-- Search on phones and tablets -->
        <div v-if="asCards" class="glass-panel res-search">
          <div class="res-search-row">
            <input v-model.trim="filters.name_surname" class="res-search-name" type="search" autocomplete="off" enterkeyhint="search" :placeholder="t('admin.searchName')" :aria-label="t('admin.searchName')" />
            <button type="button" class="btn btn-secondary-soft" :aria-expanded="filtersOpen" aria-controls="res-more-filters" @click="filtersOpen = !filtersOpen">
              <i class="fa-solid fa-sliders" aria-hidden="true"></i> {{ t('admin.filters') }}<span v-if="hiddenFilters" class="res-filter-count">{{ hiddenFilters }}</span>
            </button>
            <template v-if="!onPhone || filtersOpen">
              <div class="res-date-field">
                <input v-model.trim="filters.date" type="text" autocomplete="off" :placeholder="t('admin.datePlaceholder')" :aria-label="t('admin.date')" />
                <span class="res-date-pick">
                  <i class="fa-solid fa-calendar-days" aria-hidden="true"></i>
                  <input type="date" :value="pickedDate" :aria-label="t('admin.pickDate')" @input="pickDate" @click="openDatePicker" />
                </span>
              </div>
              <button type="button" class="btn btn-secondary-soft" :class="{ active: filters.date === quickDate('today') }" @click="setQuickDate('today')">{{ t('admin.today') }}</button>
              <button type="button" class="btn btn-secondary-soft" :class="{ active: filters.date === quickDate('tomorrow') }" @click="setQuickDate('tomorrow')">{{ t('admin.tomorrow') }}</button>
            </template>
            <button v-if="isFiltered" type="button" class="btn btn-ghost" @click="clearFilters">
              <i class="fa-solid fa-xmark" aria-hidden="true"></i> {{ t('admin.clearFilters') }}
            </button>
          </div>
          <div v-show="filtersOpen" id="res-more-filters" class="res-search-more">
            <label class="field">
              <span>{{ t('admin.status') }}</span>
              <select v-model="filters.status">
                <option v-for="[value, label] in STATUSES" :key="value" :value="value">{{ t(label) }}</option>
              </select>
            </label>
            <label class="field">
              <span>{{ t('admin.worker') }}</span>
              <select v-model="filters.worker">
                <option value="">{{ t('admin.both') }}</option>
                <option value="Roman">Roman</option>
                <option value="Evka">Evka</option>
              </select>
            </label>
            <label class="field"><span>{{ t('admin.time') }}</span><input v-model.trim="filters.slot" type="text" autocomplete="off" placeholder="HH:MM" /></label>
            <label class="field"><span>{{ t('admin.service') }}</span><input v-model.trim="filters.type" type="text" autocomplete="off" /></label>
            <label class="field"><span>{{ t('admin.phone') }}</span><input v-model.trim="filters.phone_number" type="tel" autocomplete="off" /></label>
            <label class="field"><span>{{ t('admin.email') }}</span><input v-model.trim="filters.email" type="text" inputmode="email" autocomplete="off" /></label>
          </div>
        </div>

        <!-- Toolbar -->
        <div v-else class="res-toolbar">
          <div class="res-toolbar-group">
            <button class="btn btn-secondary-soft" @click="filters.worker = filters.worker === 'Roman' ? '' : 'Roman'; loadReservations(1)" :class="{ active: filters.worker === 'Roman' }">Roman</button>
            <button class="btn btn-secondary-soft" @click="filters.worker = filters.worker === 'Evka' ? '' : 'Evka'; loadReservations(1)" :class="{ active: filters.worker === 'Evka' }">Evka</button>
          </div>
          <div class="res-toolbar-group">
            <button class="btn btn-secondary-soft" @click="setQuickDate('today')">
              <i class="fa-solid fa-calendar-day"></i> {{ t('admin.today') }}
            </button>
            <button class="btn btn-secondary-soft" @click="setQuickDate('tomorrow')">
              <i class="fa-solid fa-calendar-plus"></i> {{ t('admin.tomorrow') }}
            </button>
            <button class="btn btn-ghost" @click="clearFilters">
              <i class="fa-solid fa-xmark"></i> {{ t('admin.clearFilters') }}
            </button>
          </div>
          <div class="res-toolbar-group res-toolbar-right">
            <label class="meta-label" style="margin:0">{{ t('admin.perPage') }}:</label>
            <select class="select-inline" :value="pagination.files_per_page" @change="saveFilesPerPage($event.target.value)">
              <option value="5">5</option><option value="10">10</option><option value="20">20</option><option value="50">50</option><option value="100">100</option>
            </select>
          </div>
        </div>

        <load-failed v-if="failed" :busy="loading" @retry="loadReservations()" />

        <!-- Cards on phones and tablets -->
        <div v-else-if="asCards" ref="resultsTop" class="res-cards" :aria-busy="loading">
          <div v-if="!reservations.length" class="glass-panel res-table-empty">
            <p>{{ loading ? t('common.loading') : t('admin.noReservations') }}</p>
            <button v-if="!loading && isFiltered && when !== 'all'" type="button" class="btn btn-secondary-soft" @click="setWhen('all')">{{ t('admin.searchAll') }}</button>
          </div>
          <article v-for="r in reservations" :key="r.id" class="glass-panel res-card" :class="{ 'is-phone': onPhone, 'is-pending': isWaiting(r), 'is-cancelled': isCancelledRes(r) }">
            <div class="res-card-head">
              <p v-if="onPhone" class="res-card-when"><strong><span class="res-card-weekday">{{ shortDay(r) }}</span> {{ hours(r) }}</strong></p>
              <p v-else class="res-card-when"><strong><span class="res-card-weekday">{{ weekday(r) }}</span> {{ fullDay(r) }}</strong> <span>{{ hours(r) }}</span></p>
              <span class="res-status-badges"><span v-if="r.is_past && !isCancelledRes(r)" class="res-status-badge status-past">{{ t('admin.over') }}</span><span class="res-status-badge" :class="resStatusClass(r)">{{ resStatusLabel(r) }}</span></span>
            </div>
            <div>
              <h2 class="res-card-name"><router-link :to="'/sprava/rezervacie/' + r.id" :title="t('admin.editReservation')">{{ r.name_surname }}<i class="fa-solid fa-chevron-right" aria-hidden="true"></i></router-link></h2>
              <p class="res-card-service"><span class="worker-dot" :style="r.worker === 'Evka' ? 'background:#db2777' : 'background:#0f7e7a'"></span>{{ r.worker }} · {{ massage(r) }}</p>
              <p v-if="onPhone && !opened.has(r.id) && noteLength(r)" class="res-card-hint"><i class="fa-regular fa-comment" aria-hidden="true"></i> {{ [r.special_request, r.personal_note, r.cancellation_reason].filter(Boolean).join(' · ') }}</p>
            </div>
            <div v-if="onPhone && isWaiting(r)" class="res-card-decide">
              <button type="button" class="btn btn-primary-strong" @click="promptApprove(r)"><i class="fa-solid fa-check" aria-hidden="true"></i> {{ t('admin.approve') }}</button>
              <button type="button" class="btn btn-secondary-soft" @click="promptDeactivate(r)">{{ t('admin.cancelShort') }}</button>
            </div>
            <div v-if="onPhone" class="res-card-quick">
              <a v-if="r.phone_number" :href="phoneHref(r.phone_number)"><i class="fa-solid fa-phone" aria-hidden="true"></i><span>{{ r.phone_number }}</span></a>
              <button type="button" :aria-expanded="opened.has(r.id)" :aria-label="t(opened.has(r.id) ? 'admin.less' : 'admin.more') + ': ' + r.name_surname" @click="toggle(r.id)">{{ t(opened.has(r.id) ? 'admin.less' : 'admin.more') }} <i class="fa-solid" :class="opened.has(r.id) ? 'fa-chevron-up' : 'fa-chevron-down'" aria-hidden="true"></i></button>
            </div>
            <template v-if="!onPhone || opened.has(r.id)">
              <div v-if="(r.phone_number && !onPhone) || r.email" class="res-card-links">
                <a v-if="r.phone_number && !onPhone" :href="phoneHref(r.phone_number)"><i class="fa-solid fa-phone" aria-hidden="true"></i><span>{{ r.phone_number }}</span></a>
                <a v-if="r.email" :href="'mailto:' + r.email"><i class="fa-solid fa-envelope" aria-hidden="true"></i><span>{{ r.email }}</span></a>
              </div>
              <div v-if="noteLength(r)" class="res-card-notes">
                <div v-if="r.special_request" class="td-note"><span class="meta-label">{{ t('admin.client') }}</span> {{ r.special_request }}</div>
                <div v-if="r.personal_note" class="td-note td-note--admin"><span class="meta-label">Admin</span> {{ r.personal_note }}</div>
                <div v-if="r.cancellation_reason" class="td-note td-note--cancel"><span class="meta-label">{{ t('admin.cancellation') }}</span> {{ r.cancellation_reason }}</div>
              </div>
              <div class="res-card-bottom">
                <button v-if="!onPhone && isWaiting(r)" type="button" class="btn btn-primary-strong wide-button" @click="promptApprove(r)">
                  <i class="fa-solid fa-check" aria-hidden="true"></i> {{ t('admin.approve') }}
                </button>
                <div class="res-card-actions">
                  <router-link v-if="nextTerm(r)" :to="nextTerm(r)"><i class="fa-solid fa-calendar-plus" aria-hidden="true"></i>{{ t('admin.nextTerm') }}</router-link>
                  <button v-if="canCancel(r) && !(onPhone && isWaiting(r))" type="button" @click="promptDeactivate(r)"><i class="fa-solid fa-ban" aria-hidden="true"></i>{{ t('admin.cancelShort') }}</button>
                  <button type="button" @click="promptNote(r)"><i class="fa-solid fa-pen" aria-hidden="true"></i>{{ t('admin.addNote') }}</button>
                  <button v-if="canResend(r)" type="button" :title="t('admin.resend')" @click="promptResend(r)"><i class="fa-solid fa-paper-plane" aria-hidden="true"></i>{{ t('admin.resendShort') }}</button>
                </div>
                <div class="res-card-foot">
                  <span class="res-created-label">{{ t('profile.created') }} {{ created(r) }}</span>
                  <button type="button" class="res-card-delete" @click="promptDelete(r)"><i class="fa-solid fa-trash" aria-hidden="true"></i>{{ t('common.delete') }}</button>
                </div>
              </div>
            </template>
          </article>
        </div>

        <!-- Table -->
        <div v-else class="glass-panel res-table-wrap">
          <table class="res-table" :aria-busy="loading">
            <thead>
              <tr>
                <th class="col-date">{{ t('admin.date') }}<br><input v-model.trim="filters.date" class="th-filter" :placeholder="t('admin.datePlaceholder')" /></th>
                <th class="col-time">{{ t('admin.time') }}<br><input v-model.trim="filters.slot" class="th-filter" placeholder="HH:MM" /></th>
                <th class="col-worker">{{ t('admin.worker') }}<br><input v-model.trim="filters.worker" class="th-filter" placeholder="Roman / Evka" /></th>
                <th class="col-name">{{ t('admin.name') }}<br><input v-model.trim="filters.name_surname" class="th-filter" :placeholder="t('admin.name')" /></th>
                <th class="col-service">{{ t('admin.service') }}<br><input v-model.trim="filters.type" class="th-filter" :placeholder="t('admin.service')" /></th>
                <th class="col-contact">{{ t('admin.contact') }}<br><input v-model.trim="filters.phone_number" class="th-filter" :placeholder="t('admin.phone')" /></th>
                <th class="col-status">{{ t('admin.status') }}<br>
                  <select v-model="filters.status" class="th-filter" :aria-label="t('admin.status')">
                    <option v-for="[value, label] in STATUSES" :key="value" :value="value">{{ t(label) }}</option>
                  </select></th>
                <th>{{ t('admin.notes') }}</th>
                <th class="col-actions">{{ t('admin.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!reservations.length">
                <td colspan="9" class="res-table-empty">
                  <p>{{ loading ? t('common.loading') : t('admin.noReservations') }}</p>
                  <button v-if="!loading && isFiltered && when !== 'all'" type="button" class="btn btn-secondary-soft" @click="setWhen('all')">{{ t('admin.searchAll') }}</button>
                </td>
              </tr>
              <tr v-for="r in reservations" :key="r.id" :class="{ 'row-inactive': isCancelledRes(r), 'row-pending': isWaiting(r) }">
                <td class="td-date"><strong>{{ fullDay(r) }}</strong></td>
                <td class="td-time">{{ hours(r) }}</td>
                <td>
                  <span class="worker-dot" :style="r.worker === 'Evka' ? 'background:#db2777' : 'background:#0f7e7a'"></span>
                  {{ r.worker }}
                </td>
                <td>
                  <router-link class="td-name" :to="'/sprava/rezervacie/' + r.id" :title="t('admin.editReservation')">{{ r.name_surname }}</router-link>
                  <div class="td-sub" :title="t('profile.created')">{{ created(r) }}</div>
                </td>
                <td>{{ massage(r) }}</td>
                <td>
                  <div v-if="r.phone_number" class="td-contact"><i class="fa-solid fa-phone td-icon"></i>{{ r.phone_number }}</div>
                  <div v-if="r.email" class="td-contact"><i class="fa-solid fa-envelope td-icon"></i><span>{{ r.email }}</span></div>
                  <span v-if="!r.phone_number && !r.email">-</span>
                </td>
                <td>
                  <span class="res-status-badges"><span class="res-status-badge" :class="resStatusClass(r)">{{ resStatusLabel(r) }}</span><span v-if="r.is_past && !isCancelledRes(r)" class="res-status-badge status-past">{{ t('admin.over') }}</span></span>
                </td>
                <td class="td-notes">
                  <component v-if="noteLength(r)" :is="noteLength(r) > 60 ? 'button' : 'div'" class="td-notes-text" :class="{ 'is-open': opened.has(r.id) }" :type="noteLength(r) > 60 ? 'button' : null"
                             :aria-expanded="noteLength(r) > 60 ? opened.has(r.id) : null" :title="noteLength(r) > 60 && !opened.has(r.id) ? t('admin.wholeNote') : null" @click="noteLength(r) > 60 && toggle(r.id)">
                    <span v-if="r.special_request" class="td-note"><b>{{ t('admin.client') }}:</b> {{ r.special_request }} </span>
                    <span v-if="r.personal_note" class="td-note td-note--admin"><b>Admin:</b> {{ r.personal_note }} </span>
                    <span v-if="r.cancellation_reason" class="td-note td-note--cancel"><b>{{ t('admin.cancellation') }}:</b> {{ r.cancellation_reason }}</span>
                  </component>
                  <span v-else class="td-muted">–</span>
                </td>
                <td class="td-actions">
                  <router-link v-if="nextTerm(r)" class="btn-icon btn-icon--send" :to="nextTerm(r)" :title="t('admin.nextTerm')" :aria-label="t('admin.nextTerm')">
                    <i class="fa-solid fa-calendar-plus"></i>
                  </router-link>
                  <button v-if="isWaiting(r)" class="btn-icon btn-icon--ok" :title="t('admin.approve')" @click="promptApprove(r)">
                    <i class="fa-solid fa-check"></i>
                  </button>
                  <button v-if="canCancel(r)" class="btn-icon btn-icon--warn" :title="t('admin.cancelShort')" @click="promptDeactivate(r)">
                    <i class="fa-solid fa-ban"></i>
                  </button>
                  <button class="btn-icon btn-icon--note" :title="t('admin.addNoteFull')" @click="promptNote(r)">
                    <i class="fa-solid fa-pen"></i>
                  </button>
                  <button v-if="canResend(r)" class="btn-icon btn-icon--send" :title="t('admin.resend')" @click="promptResend(r)">
                    <i class="fa-solid fa-paper-plane"></i>
                  </button>
                  <button class="btn-icon btn-icon--del" :title="t('common.delete')" @click="promptDelete(r)">
                    <i class="fa-solid fa-trash"></i>
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Pagination -->
        <div v-if="!failed" class="res-pagination">
          <button class="btn btn-secondary-soft" :disabled="pagination.current_page <= 1" :aria-label="t('admin.prev')" @click="goToPage(pagination.current_page - 1)">
            <i class="fa-solid fa-chevron-left"></i>
          </button>
          <span class="res-page-info">{{ pagination.current_page }} / {{ pagination.total_pages }} &nbsp;·&nbsp; {{ pagination.total_files }} {{ t('admin.total') }}</span>
          <button class="btn btn-secondary-soft" :disabled="pagination.current_page >= pagination.total_pages" :aria-label="t('admin.next')" @click="goToPage(pagination.current_page + 1)">
            <i class="fa-solid fa-chevron-right"></i>
          </button>
        </div>

      </template>
    </section>
  `,
});

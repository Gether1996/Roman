const { computed, defineComponent, nextTick, reactive, ref, onBeforeUnmount, onMounted, watch } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { store } from '../store.js';
import { tellApproved } from '../utils/approval.js';
import { escapeHtml, phoneHref } from '../utils/formatters.js';

export const AllReservationsView = defineComponent({
  name: 'AllReservationsView',
  setup() {
    const { t, locale } = useI18n();
    const loading = ref(true);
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
      date: '',
      slot: '',
      type: '',
      worker: '',
      created_at: '',
      special_request: '',
      status: '',
    });
    const sortBy = ref('datetime_from');
    const order = ref('desc');
    let debounceTimer = null;

    // The table with all its columns needs a wide screen; phones and tablets get cards.
    const cardsQuery = window.matchMedia('(max-width: 1240px)');
    const asCards = ref(cardsQuery.matches);
    const onWidthChange = (event) => { asCards.value = event.matches; };
    const filtersOpen = ref(false);
    const resultsTop = ref(null);
    const isFiltered = computed(() => Object.values(filters).some(Boolean));
    const hiddenFilters = computed(() => Object.entries(filters)
      .filter(([key, value]) => value && !['name_surname', 'date'].includes(key)).length);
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
      const query = new URLSearchParams({
        ...filters,
        page: String(page),
        sort_by: sortBy.value,
        order: order.value,
      });

      try {
        const data = await fetchJSON(`/get_all_reservations_data/?${query.toString()}`);
        reservations.value = data.reservations || [];
        Object.assign(pagination, data.pagination || {});
      } finally {
        loading.value = false;
      }
    }

    function queueReload() {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => loadReservations(1), 250);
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
      loadReservations(1);
    }

    async function goToPage(page) {
      await loadReservations(page);
      if (asCards.value) {
        await nextTick();
        resultsTop.value?.scrollIntoView({ block: 'start' });
      }
    }

    function weekday(reservation) {
      const [day, month, year] = reservation.date.split('.');
      return new Date(year, month - 1, day).toLocaleDateString(locale.value, { weekday: 'short' });
    }

    const describe = (reservation) => `${reservation.name_surname}, ${reservation.date} ${reservation.slot}`;

    async function showFailure(error) {
      await window.Swal.fire({
        icon: 'error',
        title: localizedBackendMessage(error.data, store.language, t('reservation.failed')),
        confirmButtonColor: '#0f7e7a',
      });
      loadReservations(pagination.current_page);
    }

    async function promptDeactivate(reservation) {
      const result = await window.Swal.fire({
        title: t('profile.cancelConfirm'),
        text: describe(reservation),
        input: 'text',
        inputLabel: t(reservation.email ? 'admin.messageForClient' : 'admin.cancelReason'),
        inputAttributes: { maxlength: 254 },
        showCancelButton: true,
        confirmButtonText: t('profile.cancelReservation'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#b45309',
      });

      if (!result.isConfirmed) {
        return;
      }

      try {
        await fetchJSON('/deactivate_reservation_by_admin/', {
          method: 'DELETE',
          body: JSON.stringify({ id: reservation.id, note: result.value || '' }),
        });
        loadReservations(pagination.current_page);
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
        tellApproved(t, response, { phone: reservation.phone_number, email: reservation.email });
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
        await fetchJSON('/delete_reservation/', {
          method: 'DELETE',
          body: JSON.stringify({ id: reservation.id }),
        });
        loadReservations(pagination.current_page);
      } catch (error) {
        showFailure(error);
      }
    }

    async function promptNote(reservation) {
      const result = await window.Swal.fire({
        title: t('admin.addNoteFull'),
        input: 'text',
        inputValue: reservation.personal_note || '',
        inputAttributes: { maxlength: 200 },
        showCancelButton: true,
        confirmButtonText: t('common.save'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#0f7e7a',
      });

      if (!result.isConfirmed) {
        return;
      }

      try {
        await fetchJSON('/add_personal_note/', {
          method: 'POST',
          body: JSON.stringify({ id: reservation.id, note: result.value || '' }),
        });
        loadReservations(pagination.current_page);
      } catch (error) {
        showFailure(error);
      }
    }

    async function promptResend(reservation) {
      if (!reservation.email) {
        window.Swal.fire({ icon: 'info', title: t('admin.resendNoEmail'), confirmButtonColor: '#0f7e7a' });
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

    // The e-mail says "confirmed", so only an approved reservation can get it.
    function canResend(r) {
      return resStatusClass(r) === 'status-ok';
    }

    function resStatusLabel(r) {
      if (isCancelledRes(r)) return t('admin.cancelledLabel');
      if (r.status === 'Schválená') return t('admin.approved');
      if (r.status === 'Čaká sa schválenie') return t('admin.pending');
      return r.status;
    }

    async function saveFilesPerPage(value) {
      await fetchJSON('/save_settings/', {
        method: 'POST',
        body: JSON.stringify({ files_per_page: value }),
      });
      loadReservations(1);
    }

    watch(filters, queueReload, { deep: true });
    watch(() => store.isSuperuser, () => loadReservations(1)); // signed in here, e.g. after a link from an e-mail
    onMounted(() => {
      cardsQuery.addEventListener('change', onWidthChange);
      loadReservations(1);
    });
    onBeforeUnmount(() => cardsQuery.removeEventListener('change', onWidthChange));

    return {
      store,
      loading,
      reservations,
      pagination,
      filters,
      sortBy,
      order,
      locale,
      asCards,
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
      phoneHref,
      isCancelledRes,
      loadReservations,
      promptDeactivate,
      promptApprove,
      promptDelete,
      promptNote,
      promptResend,
      saveFilesPerPage,
      resStatusClass,
      canResend,
      resStatusLabel,
      t,
    };
  },
  template: `
    <section class="page-section container-shell page-section-wide reservations-page">
      <div class="section-header">
        <span class="section-kicker">Admin</span>
        <h1>{{ t('admin.reservationsTitle') }}</h1>
      </div>

      <div v-if="!store.isSuperuser" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <button v-if="!store.isAuthenticated" type="button" class="btn btn-primary-strong" @click="store.openAuth('login')">{{ t('nav.login') }}</button>
        <router-link v-else class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <template v-else>

        <!-- Search on phones and tablets -->
        <div v-if="asCards" class="glass-panel res-search">
          <div class="res-search-main">
            <label class="field">
              <span>{{ t('admin.name') }}</span>
              <input v-model.trim="filters.name_surname" type="search" autocomplete="off" enterkeyhint="search" />
            </label>
            <div class="field res-date-field">
              <label for="res-date">{{ t('admin.date') }}</label>
              <input id="res-date" v-model.trim="filters.date" type="text" autocomplete="off" placeholder="DD.MM.YYYY" />
              <span class="res-date-pick">
                <i class="fa-solid fa-calendar-days" aria-hidden="true"></i>
                <input type="date" :value="pickedDate" :aria-label="t('admin.pickDate')" @input="pickDate" @click="openDatePicker" />
              </span>
            </div>
          </div>
          <div class="res-search-quick">
            <button type="button" class="btn btn-secondary-soft" :class="{ active: filters.date === quickDate('today') }" @click="setQuickDate('today')">{{ t('admin.today') }}</button>
            <button type="button" class="btn btn-secondary-soft" :class="{ active: filters.date === quickDate('tomorrow') }" @click="setQuickDate('tomorrow')">{{ t('admin.tomorrow') }}</button>
            <button type="button" class="btn btn-secondary-soft" :aria-expanded="filtersOpen" aria-controls="res-more-filters" @click="filtersOpen = !filtersOpen">
              <i class="fa-solid fa-sliders" aria-hidden="true"></i> {{ t('admin.filters') }}<span v-if="hiddenFilters" class="res-filter-count">{{ hiddenFilters }}</span>
            </button>
            <button v-if="isFiltered" type="button" class="btn btn-ghost" @click="clearFilters">
              <i class="fa-solid fa-xmark" aria-hidden="true"></i> {{ t('admin.clearFilters') }}
            </button>
          </div>
          <div v-show="filtersOpen" id="res-more-filters" class="res-search-more">
            <label class="field">
              <span>{{ t('admin.status') }}</span>
              <select v-model="filters.status">
                <option value="">{{ t('admin.all') }}</option>
                <option value="Čaká sa schválenie">{{ t('admin.pending') }}</option>
                <option value="Schválená">{{ t('admin.approved') }}</option>
                <option value="Zrušená">{{ t('admin.cancelledLabel') }}</option>
                <option value="Zrušená zákazníkom">{{ t('admin.cancelledByClient') }}</option>
                <option value="Zrušená Masérom">{{ t('admin.cancelledByTherapist') }}</option>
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
            <label class="field">
              <span>{{ t('admin.perPage') }}</span>
              <select :value="pagination.files_per_page" @change="saveFilesPerPage($event.target.value)">
                <option value="5">5</option><option value="10">10</option><option value="20">20</option><option value="50">50</option><option value="100">100</option>
              </select>
            </label>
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

        <!-- Cards on phones and tablets -->
        <div v-if="asCards" ref="resultsTop" class="res-cards" :aria-busy="loading">
          <p v-if="!reservations.length" class="glass-panel res-table-empty">{{ loading ? t('common.loading') : t('admin.noReservations') }}</p>
          <article v-for="r in reservations" :key="r.id" class="glass-panel res-card" :class="{ 'is-pending': resStatusClass(r) === 'status-pending', 'is-cancelled': isCancelledRes(r) }">
            <div class="res-card-head">
              <p class="res-card-when"><strong><span class="res-card-weekday">{{ weekday(r) }}</span> {{ r.date }}</strong> <span>{{ r.slot.replace('-', ' – ') }}</span></p>
              <span class="res-status-badge" :class="resStatusClass(r)">{{ resStatusLabel(r) }}</span>
            </div>
            <div>
              <h2 class="res-card-name">{{ r.name_surname }}</h2>
              <p class="res-card-service"><span class="worker-dot" :style="r.worker === 'Evka' ? 'background:#db2777' : 'background:#0f7e7a'"></span>{{ r.worker }} · {{ r.massage_name || '-' }}</p>
            </div>
            <div v-if="r.phone_number || r.email" class="res-card-links">
              <a v-if="r.phone_number" :href="phoneHref(r.phone_number)"><i class="fa-solid fa-phone" aria-hidden="true"></i><span>{{ r.phone_number }}</span></a>
              <a v-if="r.email" :href="'mailto:' + r.email"><i class="fa-solid fa-envelope" aria-hidden="true"></i><span>{{ r.email }}</span></a>
            </div>
            <div v-if="r.special_request || r.personal_note || r.cancellation_reason" class="res-card-notes">
              <div v-if="r.special_request" class="td-note"><span class="meta-label">{{ t('admin.client') }}</span> {{ r.special_request }}</div>
              <div v-if="r.personal_note" class="td-note td-note--admin"><span class="meta-label">Admin</span> {{ r.personal_note }}</div>
              <div v-if="r.cancellation_reason" class="td-note td-note--cancel"><span class="meta-label">{{ t('admin.cancellation') }}</span> {{ r.cancellation_reason }}</div>
            </div>
            <div class="res-card-bottom">
              <button v-if="r.status === 'Čaká sa schválenie'" type="button" class="btn btn-primary-strong wide-button" @click="promptApprove(r)">
                <i class="fa-solid fa-check" aria-hidden="true"></i> {{ t('admin.approve') }}
              </button>
              <div class="res-card-actions">
                <button v-if="!isCancelledRes(r)" type="button" @click="promptDeactivate(r)"><i class="fa-solid fa-ban" aria-hidden="true"></i>{{ t('admin.cancelShort') }}</button>
                <button type="button" @click="promptNote(r)"><i class="fa-solid fa-pen" aria-hidden="true"></i>{{ t('admin.addNote') }}</button>
                <button v-if="canResend(r)" type="button" :title="t('admin.resend')" @click="promptResend(r)"><i class="fa-solid fa-paper-plane" aria-hidden="true"></i>{{ t('admin.resendShort') }}</button>
              </div>
              <div class="res-card-foot">
                <span class="res-created-label">{{ t('profile.created') }} {{ r.created_at.slice(0, 16) }}</span>
                <button type="button" class="res-card-delete" @click="promptDelete(r)"><i class="fa-solid fa-trash" aria-hidden="true"></i>{{ t('common.delete') }}</button>
              </div>
            </div>
          </article>
        </div>

        <!-- Table -->
        <div v-else class="glass-panel res-table-wrap">
          <table class="res-table">
            <thead>
              <tr>
                <th class="col-date">{{ t('admin.date') }}<br><input v-model.trim="filters.date" class="th-filter" placeholder="DD.MM.YYYY" /></th>
                <th class="col-time">{{ t('admin.time') }}<br><input v-model.trim="filters.slot" class="th-filter" placeholder="HH:MM" /></th>
                <th class="col-worker">{{ t('admin.worker') }}<br><input v-model.trim="filters.worker" class="th-filter" placeholder="Roman / Evka" /></th>
                <th class="col-name">{{ t('admin.name') }}<br><input v-model.trim="filters.name_surname" class="th-filter" placeholder="Meno" /></th>
                <th class="col-service">{{ t('admin.service') }}<br><input v-model.trim="filters.type" class="th-filter" :placeholder="t('admin.service')" /></th>
                <th class="col-contact">{{ t('admin.contact') }}<br><input v-model.trim="filters.phone_number" class="th-filter" :placeholder="t('admin.phonePlaceholder')" /></th>
                <th class="col-status">{{ t('admin.status') }}<br><input v-model.trim="filters.status" class="th-filter" :placeholder="t('admin.status')" /></th>
                <th class="hide-tablet">{{ t('admin.notes') }}</th>
                <th class="col-actions">{{ t('admin.actions') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="loading">
                <td colspan="9" class="res-table-empty">{{ t('common.loading') }}</td>
              </tr>
              <tr v-else-if="!reservations.length">
                <td colspan="9" class="res-table-empty">{{ t('admin.noReservations') }}</td>
              </tr>
              <tr v-for="r in reservations" :key="r.id" :class="{ 'row-inactive': isCancelledRes(r), 'row-pending': resStatusClass(r) === 'status-pending' }">
                <td class="td-date"><strong>{{ r.date }}</strong></td>
                <td class="td-time">{{ r.slot }}</td>
                <td>
                  <span class="worker-dot" :style="r.worker === 'Evka' ? 'background:#db2777' : 'background:#0f7e7a'"></span>
                  {{ r.worker }}
                </td>
                <td>
                  <div>{{ r.name_surname }}</div>
                  <div class="td-sub">{{ r.created_at }}</div>
                </td>
                <td>{{ r.massage_name || '-' }}</td>
                <td>
                  <div v-if="r.phone_number"><i class="fa-solid fa-phone td-icon"></i>{{ r.phone_number }}</div>
                  <div v-if="r.email"><i class="fa-solid fa-envelope td-icon"></i>{{ r.email }}</div>
                  <span v-if="!r.phone_number && !r.email">-</span>
                </td>
                <td>
                  <span class="res-status-badge" :class="resStatusClass(r)">{{ resStatusLabel(r) }}</span>
                </td>
                <td class="td-notes hide-tablet">
                  <div v-if="r.special_request" class="td-note"><span class="meta-label">{{ t('admin.client') }}</span> {{ r.special_request }}</div>
                  <div v-if="r.personal_note" class="td-note td-note--admin"><span class="meta-label">Admin</span> {{ r.personal_note }}</div>
                  <div v-if="r.cancellation_reason" class="td-note td-note--cancel"><span class="meta-label">{{ t('admin.cancellation') }}</span> {{ r.cancellation_reason }}</div>
                  <span v-if="!r.special_request && !r.personal_note && !r.cancellation_reason" class="td-muted">–</span>
                </td>
                <td class="td-actions">
                  <button v-if="r.status === 'Čaká sa schválenie'" class="btn-icon btn-icon--ok" :title="t('admin.approve')" @click="promptApprove(r)">
                    <i class="fa-solid fa-check"></i>
                  </button>
                  <button v-if="r.active" class="btn-icon btn-icon--warn" :title="t('admin.deactivate')" @click="promptDeactivate(r)">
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
        <div class="res-pagination">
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

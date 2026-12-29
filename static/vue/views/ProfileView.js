const { defineComponent, ref, onMounted, watch } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { formatServiceName } from '../utils/formatters.js';
import { store } from '../store.js';

export const ProfileView = defineComponent({
  name: 'ProfileView',
  setup() {
    const { t, locale } = useI18n();
    const loading = ref(true);
    const reservations = ref([]);

    async function loadReservations() {
      loading.value = true;
      try {
        const data = await fetchJSON('/api/my-reservations/');
        reservations.value = data.reservations || [];
      } catch (error) {
        reservations.value = [];
      } finally {
        loading.value = false;
      }
    }

    async function cancelReservation(reservationId) {
      const result = await window.Swal.fire({
        title: t('profile.cancelConfirm'),
        input: 'text',
        inputLabel: t('profile.cancellationReason'),
        inputAttributes: { maxlength: 254 },
        showCancelButton: true,
        confirmButtonText: t('profile.cancelReservation'),
        cancelButtonText: t('reservation.back'),
        confirmButtonColor: '#b83b5e',
        inputValidator: (value) => {
          if (!value) {
            return t('profile.enterReason');
          }
          return null;
        },
      });

      if (!result.isConfirmed) {
        return;
      }

      try {
        await fetchJSON('/deactivate_reservation/', {
          method: 'DELETE',
          body: JSON.stringify({
            reservation_id: reservationId,
            reason: result.value,
          }),
        });
        await loadReservations();
        await window.Swal.fire({
          icon: 'success',
          title: t('profile.cancelled'),
          confirmButtonColor: '#0f7e7a',
        });
      } catch (error) {
        await window.Swal.fire({
          icon: 'error',
          title: localizedBackendMessage(error.data, store.language, t('reservation.failed')),
          confirmButtonColor: '#0f7e7a',
        });
        await loadReservations();
      }
    }

    function isCancelled(reservation) {
      return !reservation.active
        && (!!reservation.cancellation_reason
          || (typeof reservation.status === 'string' && reservation.status.startsWith('Zrušená')));
    }

    // A reservation waiting for approval can be cancelled too, it already holds the time.
    function canCancel(reservation) {
      return !reservation.is_past && !isCancelled(reservation);
    }

    function statusClass(reservation) {
      if (isCancelled(reservation)) return 'status-cancelled';
      if (reservation.status === 'Schválená') return 'status-ok';
      return 'status-pending';
    }

    function statusLabel(reservation) {
      if (isCancelled(reservation)) {
        return t('profile.cancelled');
      }
      if (reservation.status === 'Schválená') {
        return t('profile.statusApproved');
      }
      if (reservation.status === 'Čaká sa schválenie') {
        return t('profile.statusPending');
      }
      return reservation.status;
    }

    function serviceName(reservation) {
      return formatServiceName(reservation.massage_name, locale.value) || '-';
    }

    // C4 FIX: Also reload when user logs in while already on profile page
    watch(() => store.isAuthenticated, (isAuth) => {
      if (isAuth) {
        loadReservations();
      }
    });

    onMounted(loadReservations);

    async function deleteAccount() {
      const en = store.language === 'en';
      const result = await window.Swal.fire({
        title: en ? 'Delete your account?' : 'Zrušiť účet?',
        text: en
          ? 'Your account will be permanently deleted. Reservations already made stay valid. Enter your password to confirm.'
          : 'Váš účet bude natrvalo zrušený. Už vytvorené rezervácie zostávajú platné. Pre potvrdenie zadajte heslo.',
        input: 'password',
        inputPlaceholder: en ? 'Password' : 'Heslo',
        showCancelButton: true,
        confirmButtonText: en ? 'Delete account' : 'Zrušiť účet',
        cancelButtonText: t('common.cancel'),
        confirmButtonColor: '#b83b5e',
        inputValidator: (value) => (!value ? (en ? 'Enter your password.' : 'Zadajte heslo.') : null),
      });
      if (!result.isConfirmed) return;
      try {
        await fetchJSON('/api/delete-account/', { method: 'POST', body: JSON.stringify({ password: result.value }) });
        await window.Swal.fire({ icon: 'success', title: en ? 'Your account was deleted.' : 'Účet bol zrušený.', confirmButtonColor: '#0f7e7a' });
        window.location.href = '/';
      } catch (error) {
        const data = error?.data || {};
        await window.Swal.fire({ icon: 'error', title: (en ? data.message_en : data.message_sk) || t('reservation.failed'), confirmButtonColor: '#0f7e7a' });
      }
    }

    return {
      store,
      deleteAccount,
      loading,
      reservations,
      cancelReservation,
      canCancel,
      statusClass,
      statusLabel,
      serviceName,
      t,
    };
  },
  template: `
    <section class="page-section container-shell">
      <div class="section-header">
        <span class="section-kicker">{{ store.user.email }}</span>
        <h1>{{ t('profile.title') }}</h1>
      </div>

      <div v-if="!store.isAuthenticated" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <router-link class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <div v-else-if="loading" class="glass-panel centered-copy">{{ t('common.loading') }}</div>

      <div v-else-if="reservations.length" class="res-history-list">
        <article v-for="reservation in reservations" :key="reservation.id" class="glass-panel res-history-card">

          <div class="res-history-head">
            <div class="res-history-when">
              <strong class="res-history-date-val">{{ reservation.date }}</strong>
              <span class="res-history-time-val">{{ reservation.time }}</span>
            </div>
            <span class="res-status-badge" :class="statusClass(reservation)">
              {{ statusLabel(reservation) }}
            </span>
          </div>

          <div class="res-history-body">
            <div class="res-history-field">
              <span class="meta-label">{{ t('profile.therapist') }}</span>
              <span>{{ reservation.worker }}</span>
            </div>
            <div class="res-history-field">
              <span class="meta-label">{{ t('profile.service') }}</span>
              <span>{{ serviceName(reservation) }}</span>
            </div>
            <div v-if="reservation.special_request" class="res-history-field">
              <span class="meta-label">{{ t('reservation.note') }}</span>
              <span>{{ reservation.special_request }}</span>
            </div>
            <div v-if="reservation.cancellation_reason" class="res-history-field res-history-field--full">
              <span class="meta-label">{{ t('profile.cancellationReason') }}</span>
              <span>{{ reservation.cancellation_reason }}</span>
            </div>
          </div>

          <div class="res-history-foot">
            <span class="res-created-label">{{ t('profile.created') }} {{ reservation.created_at.slice(0, 16) }}</span>
            <button
              v-if="canCancel(reservation)"
              class="btn btn-danger-soft"
              @click="cancelReservation(reservation.id)"
            >
              {{ t('profile.cancelReservation') }}
            </button>
          </div>

        </article>
      </div>

      <div v-else class="glass-panel centered-copy">{{ t('profile.noReservations') }}</div>

      <div v-if="store.isAuthenticated && !store.isSuperuser" class="profile-danger-zone">
        <span>{{ store.language === 'en' ? 'Want to delete your account and personal data?' : 'Chcete zrušiť účet a svoje osobné údaje?' }}
          <router-link to="/ochrana-osobnych-udajov/">{{ store.language === 'en' ? 'Privacy policy' : 'Ochrana osobných údajov' }}</router-link>
        </span>
        <button class="btn btn-danger-soft" @click="deleteAccount()">{{ store.language === 'en' ? 'Delete account' : 'Zrušiť účet' }}</button>
      </div>
    </section>
  `,
});

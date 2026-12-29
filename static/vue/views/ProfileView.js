const { defineComponent, ref, computed, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { longDate, plainDate, shortDate } from '../utils/booking.js';
import { rememberChoice } from '../utils/bookingChoice.js';
import { lastChoice } from '../utils/clients.js';
import { formatServiceName, phoneHref } from '../utils/formatters.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { FormField } from '../components/FormField.js';
import { store, section, tr, canBook, phonesOf } from '../store.js';

// The nearest reservation first, the past and cancelled ones below. The list has only reservations made with this
// account; older ones are attached through a link from the e-mail: /profile/#pripojit=<token>
// The part after # never leaves the browser in an address; it is only posted, and only after a click.

const PATH = '/profile/';
const CLAIM = '#pripojit=';
const OLDER_SHOWN = 5;
const OLDER_MORE = 10;

export const ProfileView = defineComponent({
  name: 'ProfileView',
  components: { ConfirmDialog, FormField },
  setup() {
    const { t, locale } = useI18n();
    const route = VueRouter.useRoute();
    const router = VueRouter.useRouter();
    const root = ref(null);

    const send = (url, data, method = 'POST') => fetchJSON(url, { method, body: JSON.stringify(data) });
    const messageOf = (error, fallback = 'auth.failed') => localizedBackendMessage(error.data, store.language, t(fallback));

    // --- List -------------------------------------------------------------
    const state = ref('loading'); // loading, failed, ready
    const reservations = ref([]);
    const olderShown = ref(OLDER_SHOWN);
    let request = 0;

    const isOver = (item) => item.is_past || item.status.startsWith('cancelled');
    const upcoming = computed(() => reservations.value.filter((item) => !isOver(item)).reverse()); // the server sends the latest first
    const older = computed(() => reservations.value.filter(isOver));

    /** The session has expired meanwhile: offer signing in instead of an error. */
    function endSession() {
      Object.assign(store, { isAuthenticated: false, isSuperuser: false, user: { email: '', name: '', surname: '', phone_number: '' } });
    }

    async function load() {
      request += 1;
      const current = request;
      state.value = 'loading';
      try {
        const data = await fetchJSON('/api/my-reservations/');
        if (current !== request) return;
        reservations.value = data.reservations;
        state.value = 'ready';
      } catch (error) {
        if (current !== request) return;
        if (error.status === 401) endSession();
        else state.value = 'failed';
      }
    }

    // Also after signing in on this page, and never the list of the previous account
    watch(() => (store.role === 'client' ? store.user.email : ''), (account) => {
      request += 1;
      reservations.value = [];
      olderShown.value = OLDER_SHOWN;
      linkState.value = '';
      claimError.value = '';
      if (account) load();
    });

    async function showOlder() {
      const first = olderShown.value;
      olderShown.value += OLDER_MORE;
      await nextTick();
      root.value?.querySelectorAll('.past-list li')[first]?.focus();
    }

    /** The name from the price list, so it is the same as in the booking. */
    function serviceName(item) {
      const service = section('services', []).find((one) => one.backend_name === item.massage_name);
      return (service && tr(service.name)) || formatServiceName(item.massage_name, locale.value) || t('reservation.stepMassage');
    }

    const statusOf = (item) => t({
      approved: 'profile.statusApproved',
      pending: item.is_past ? 'profile.statusUnconfirmed' : 'profile.statusPending',
      cancelled_by_client: 'profile.statusCancelledByYou',
      cancelled_by_salon: 'profile.statusCancelledBySalon',
    }[item.status]);

    const term = (item) => `${longDate(item.date, locale.value)}, ${item.time_from} – ${item.time_to}`;
    const pastTerm = (item) => `${shortDate(item.date, locale.value).split(' ')[0]} ${plainDate(item.date, locale.value)}, ${item.time_from}`;

    /** Step 1 of the booking with the same therapist and massage, if they are still offered. Nothing goes to the address. */
    function bookAgain(item) {
      const therapists = section('therapists', []).filter((one) => one.visible !== false && canBook(one));
      const same = lastChoice({ last: { worker: item.worker, service: item.massage_name, duration: item.duration } }, section('services', []), therapists);
      const worker = therapists.some((one) => one.key === item.worker) ? item.worker : '';
      rememberChoice({ role: store.role, worker, service: same?.service.id || '', date: '', slot: '' });
      router.push('/reservation/');
    }

    // --- Cancelling a reservation -----------------------------------------
    const cancelling = ref(null);
    const reason = ref('');
    const dialogBusy = ref(false);
    const dialogError = ref('');

    function askCancel(item) {
      reason.value = '';
      dialogError.value = '';
      cancelling.value = item;
    }

    async function confirmCancel() {
      const item = cancelling.value;
      dialogBusy.value = true;
      dialogError.value = '';
      try {
        const data = await send('/deactivate_reservation/', { reservation_id: item.id, reason: reason.value }, 'DELETE');
        if (data.status !== 'success') throw Object.assign(new Error('Refused'), { status: 404, data });
        Object.assign(item, { status: 'cancelled_by_client', cancellation_reason: reason.value.trim() });
        reservations.value = [...reservations.value];
        cancelling.value = null;
        store.notify(t('profile.cancelledDone'));
      } catch (error) {
        if (error.status === 401) {
          cancelling.value = null;
          endSession();
        } else if ([403, 404, 409].includes(error.status) || error.data?.error_code === 'RESERVATION_PAST') {
          // Changed meanwhile, e.g. cancelled by the salon: show how it is now
          cancelling.value = null;
          store.notify(messageOf(error));
          load();
        } else {
          dialogError.value = messageOf(error, 'profile.cancelFailed');
        }
      } finally {
        dialogBusy.value = false;
      }
    }

    // --- Older reservations -----------------------------------------------
    const linkState = ref(''); // '', sending, sent
    const linkError = ref('');
    const claimToken = computed(() => (route.path === PATH && route.hash.startsWith(CLAIM) ? route.hash.slice(CLAIM.length) : ''));
    const claimBusy = ref(false);
    const claimError = ref('');

    async function requestLink() {
      if (linkState.value === 'sending') return;
      linkState.value = 'sending';
      linkError.value = '';
      try {
        await send('/api/my-reservations/link/', {});
        dropClaim();
        linkState.value = 'sent';
        await nextTick();
        root.value?.querySelector('.link-sent')?.focus();
      } catch (error) {
        linkState.value = '';
        if (error.status === 401) endSession();
        else linkError.value = messageOf(error);
      }
    }

    function dropClaim() {
      claimError.value = '';
      if (claimToken.value) router.replace(PATH);
    }

    async function confirmClaim() {
      if (claimBusy.value) return;
      claimBusy.value = true;
      claimError.value = '';
      try {
        const { attached } = await send('/api/my-reservations/attach/', { token: claimToken.value });
        dropClaim();
        store.notify(attached ? t('profile.claimDone').replace('[n]', attached) : t('profile.claimNone'));
        if (attached) load();
        await nextTick();
        root.value?.querySelector('h1')?.focus();
      } catch (error) {
        if (error.status === 401) endSession();
        else claimError.value = messageOf(error);
      } finally {
        claimBusy.value = false;
      }
    }

    // --- Deleting the account ---------------------------------------------
    const deleting = ref(false);
    const password = ref('');
    const passwordError = ref('');
    watch(password, () => { passwordError.value = ''; }, { flush: 'sync' });

    function askDelete() {
      password.value = '';
      passwordError.value = '';
      dialogError.value = '';
      deleting.value = true;
    }

    async function confirmDelete() {
      if (!password.value) {
        passwordError.value = t('auth.missingPassword');
        document.getElementById('delete-password')?.focus();
        return;
      }
      dialogBusy.value = true;
      dialogError.value = '';
      try {
        await send('/api/delete-account/', { password: password.value });
        deleting.value = false;
        await store.bootstrap().catch(endSession);
        await router.push('/');
        store.notify(t('profile.deleteDone'));
      } catch (error) {
        dialogError.value = messageOf(error);
      } finally {
        password.value = '';
        dialogBusy.value = false;
      }
    }

    if (store.role === 'client') load();

    return {
      t, tr, store, root, state, load, upcoming, older, olderShown, showOlder, serviceName, statusOf, term, pastTerm, longDate, locale,
      phonesOf, phoneHref, bookAgain,
      cancelling, reason, dialogBusy, dialogError, askCancel, confirmCancel,
      linkState, linkError, requestLink, claimToken, claimBusy, claimError, confirmClaim, dropClaim,
      deleting, password, passwordError, askDelete, confirmDelete,
    };
  },
  template: `
    <section ref="root" class="page-section container-shell">
      <div class="my-reservations">
        <h1 tabindex="-1">{{ t('profile.title') }}</h1>

        <div v-if="store.isSuperuser" class="glass-panel my-empty">
          <p>{{ t('profile.adminText') }}</p>
          <router-link class="btn btn-primary-strong" to="/all_reservations/">{{ t('nav.reservations') }}</router-link>
        </div>

        <div v-else-if="!store.isAuthenticated" class="glass-panel my-empty">
          <p>{{ claimToken ? t('profile.claimSignIn') : t('profile.signInText') }}</p>
          <div>
            <button type="button" class="btn btn-primary-strong" @click="store.openAuth('login')">{{ t('nav.login') }}</button>
            <button v-if="!claimToken" type="button" class="btn btn-secondary-soft" @click="store.openAuth('register')">{{ t('nav.register') }}</button>
          </div>
        </div>

        <template v-else>
          <section v-if="claimToken" class="glass-panel my-claim" aria-labelledby="claim-title">
            <h2 id="claim-title">{{ t('profile.claimTitle') }}</h2>
            <p>{{ t('profile.claimText') }} <strong>{{ store.user.email }}</strong></p>
            <p v-if="claimError" class="form-error" role="alert">{{ claimError }}</p>
            <p v-if="linkError" class="form-error" role="alert">{{ linkError }}</p>
            <div class="my-claim-actions">
              <button v-if="claimError" type="button" class="btn btn-primary-strong" :disabled="linkState === 'sending'" @click="requestLink">{{ linkState === 'sending' ? t('common.loading') : t('auth.requestNewLink') }}</button>
              <button v-else type="button" class="btn btn-primary-strong" :disabled="claimBusy" @click="confirmClaim">{{ claimBusy ? t('common.loading') : t('profile.claimConfirm') }}</button>
              <button type="button" class="btn btn-secondary-soft" :disabled="claimBusy" @click="dropClaim">{{ t('profile.claimLater') }}</button>
            </div>
          </section>

          <p v-if="state === 'loading'" class="stage-loading" role="status"><span class="calendar-spinner"></span> {{ t('common.loading') }}</p>

          <div v-else-if="state === 'failed'" class="stage-error" role="alert">
            <p>{{ t('reservation.loadFailed') }}</p>
            <button type="button" class="btn btn-secondary-soft" @click="load">{{ t('reservation.retry') }}</button>
          </div>

          <template v-else>
            <section v-if="upcoming.length" aria-labelledby="upcoming-title">
              <h2 id="upcoming-title">{{ t('profile.upcoming') }}</h2>
              <article v-for="item in upcoming" :key="item.id" class="glass-panel my-card">
                <span class="res-status-badge" :class="item.status === 'approved' ? 'status-ok' : 'status-pending'">{{ statusOf(item) }}</span>
                <h3>
                  <span class="my-card-day">{{ longDate(item.date, locale) }}</span>
                  <span class="my-card-time">{{ item.time_from }} – {{ item.time_to }}</span>
                </h3>
                <p class="my-card-service">{{ serviceName(item) }} · {{ item.worker }}</p>
                <p v-if="item.status === 'pending'" class="my-muted">{{ t('profile.pendingNote') }}</p>
                <p v-if="item.special_request" class="my-muted">{{ t('profile.yourNote') }}: {{ item.special_request }}</p>
                <div class="my-card-foot">
                  <p v-if="phonesOf(item.worker).length">{{ t('profile.changeByPhone') }}
                    <a v-for="phone in phonesOf(item.worker)" :key="phone.number" :href="phoneHref(phone.number)" class="my-link">{{ phone.number }}</a>
                  </p>
                  <button type="button" class="my-link is-quiet" :aria-label="t('profile.cancelReservation') + ', ' + term(item)" @click="askCancel(item)">{{ t('profile.cancelReservation') }}</button>
                </div>
              </article>
            </section>

            <div v-else class="glass-panel my-empty">
              <p>{{ older.length ? t('profile.noUpcoming') : t('profile.noReservations') }}</p>
              <router-link class="btn btn-primary-strong" to="/reservation/">{{ t('nav.reserve') }}</router-link>
            </div>

            <section v-if="older.length" aria-labelledby="past-title">
              <h2 id="past-title">{{ t('profile.past') }}</h2>
              <ul class="glass-panel past-list">
                <li v-for="item in older.slice(0, olderShown)" :key="item.id" tabindex="-1">
                  <div>
                    <p class="past-when"><span>{{ pastTerm(item) }}</span><span v-if="item.status !== 'approved'" class="res-status-badge status-cancelled">{{ statusOf(item) }}</span></p>
                    <p class="my-muted">{{ serviceName(item) }} · {{ item.worker }}</p>
                    <p v-if="item.cancellation_reason" class="my-muted">{{ item.status === 'cancelled_by_client' ? t('profile.cancellationReason') : t('profile.salonMessage') }}: {{ item.cancellation_reason }}</p>
                  </div>
                  <button type="button" class="my-link" :aria-label="t('profile.bookAgain') + ': ' + serviceName(item) + ', ' + item.worker" @click="bookAgain(item)">{{ t('profile.bookAgain') }}</button>
                </li>
              </ul>
              <button v-if="older.length > olderShown" type="button" class="btn btn-secondary-soft my-more" @click="showOlder">{{ t('profile.showOlder') }}</button>
            </section>
          </template>

          <div class="my-bottom">
            <div v-if="linkState === 'sent'" class="link-sent" role="status" tabindex="-1">
              <p>{{ t('profile.linkSent') }} <strong>{{ store.user.email }}</strong></p>
              <p>{{ t('profile.linkSentHint') }} {{ t('auth.forgotSentSpam') }}</p>
            </div>
            <p v-else-if="!claimToken" class="my-offer"><span>{{ t('profile.linkOffer') }}</span>
              <button type="button" class="my-link" :disabled="linkState === 'sending'" @click="requestLink">{{ linkState === 'sending' ? t('common.loading') : t('auth.submitForgot') }}</button>
            </p>
            <p v-if="linkError && !claimToken" class="form-error" role="alert">{{ linkError }}</p>
            <p><button type="button" class="my-link is-quiet" @click="askDelete">{{ t('profile.deleteAccount') }}</button></p>
          </div>
        </template>
      </div>

      <confirm-dialog :open="!!cancelling" :title="t('profile.cancelConfirm')" :confirm-label="t('profile.cancelReservation')" :cancel-label="t('profile.keep')"
        :busy="dialogBusy" :error="dialogError" fallback=".my-reservations h1" @confirm="confirmCancel" @close="cancelling = null">
        <template v-if="cancelling">
          <p class="confirm-what"><strong>{{ longDate(cancelling.date, locale) }}, <span>{{ cancelling.time_from }} – {{ cancelling.time_to }}</span></strong>{{ serviceName(cancelling) }} · {{ cancelling.worker }}</p>
          <div class="field">
            <label for="cancel-reason">{{ t('profile.cancellationReason') }} {{ t('reservation.optional') }}</label>
            <textarea id="cancel-reason" v-model="reason" rows="2" maxlength="254"></textarea>
          </div>
        </template>
      </confirm-dialog>

      <confirm-dialog :open="deleting" :title="t('profile.deleteTitle')" :confirm-label="t('profile.deleteAccount')" :cancel-label="t('profile.deleteKeep')"
        :busy="dialogBusy" :error="dialogError" fallback=".my-reservations h1" @confirm="confirmDelete" @close="deleting = false">
        <p>{{ t('profile.deleteText') }} <router-link to="/ochrana-osobnych-udajov/" target="_blank">{{ t('profile.privacy') }}</router-link></p>
        <input type="text" name="username" autocomplete="username" :value="store.user.email" readonly hidden />
        <form-field id="delete-password" v-model="password" type="password" :label="t('auth.password')" :error="passwordError" name="password" autocomplete="current-password" data-autofocus />
      </confirm-dialog>
    </section>
  `,
});

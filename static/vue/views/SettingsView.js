const { computed, defineComponent, onBeforeUnmount, onMounted, reactive } = Vue;
const { useI18n } = VueI18n;

import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { TimeOff } from '../components/TimeOff.js';
import { section, store } from '../store.js';
import { useSchedule, WEEK } from '../utils/schedule.js';

export const SettingsView = defineComponent({
  name: 'SettingsView',
  components: { ConfirmDialog, TimeOff },
  setup() {
    const { t } = useI18n();
    const schedule = useSchedule();
    const { load, save, isValid } = schedule;
    const result = reactive({ Roman: '', Evka: '' });
    const ready = computed(() => !!schedule.workers.Roman);
    const colorOf = (worker) => section('therapists', []).find((item) => item.key === worker)?.color || 'var(--brand)';

    const start = () => load().catch(() => null); // `failed` offers another try

    async function saveWorker(worker) {
      result[worker] = '';
      if (!isValid(worker)) return;
      try {
        await save(worker);
        store.notify(t('schedule.saved', { worker }));
      } catch (error) {
        result[worker] = 'schedule.saveFailed';
      }
    }

    // Unsaved hours: the browser asks when the page is closed, the window below when the visitor goes elsewhere on the web
    const leaving = reactive({ open: false, answer: null });
    function warn(event) {
      if (!schedule.anyDirty.value) return;
      event.preventDefault();
      event.returnValue = '';
    }
    VueRouter.onBeforeRouteLeave(() => {
      if (!schedule.anyDirty.value) return true;
      leaving.answer?.(false);
      leaving.open = true;
      return new Promise((resolve) => { leaving.answer = resolve; });
    });
    function answerLeaving(go) {
      leaving.open = false;
      leaving.answer?.(go);
      leaving.answer = null;
    }

    /** Opens the native time picker (OS wheel on mobile) from anywhere on the field. */
    function openPicker(event) {
      try { event.currentTarget.showPicker(); } catch (e) { /* ignore (not user-activated / unsupported) */ }
    }

    function goToHours() {
      const heading = document.getElementById('hours-title');
      heading.scrollIntoView({ block: 'start' });
      heading.focus({ preventScroll: true });
    }

    onMounted(() => {
      window.addEventListener('beforeunload', warn);
      if (store.isSuperuser) start();
    });
    onBeforeUnmount(() => window.removeEventListener('beforeunload', warn));

    return { t, store, WEEK, ...schedule, result, ready, colorOf, start, saveWorker, leaving, answerLeaving, openPicker, goToHours };
  },
  template: `
    <section class="page-section container-shell settings-page">
      <div class="section-header admin-header">
        <span class="section-kicker">Admin</span>
        <div class="settings-title">
          <h1>{{ t('admin.settingsTitle') }}</h1>
          <button v-if="ready" type="button" class="booking-link" @click="goToHours">{{ t('schedule.title') }}<i class="fa-solid fa-arrow-down" aria-hidden="true"></i></button>
        </div>
      </div>

      <div v-if="!store.isSuperuser" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <router-link class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <div v-else-if="!ready && loading" class="glass-panel centered-copy" role="status">{{ t('common.loading') }}</div>
      <div v-else-if="!ready" class="glass-panel centered-copy" role="alert">
        <p>{{ t('schedule.loadFailed') }}</p>
        <button type="button" class="btn btn-primary-strong" @click="start">{{ t('schedule.retry') }}</button>
      </div>

      <template v-else>
        <time-off class="glass-panel settings-card" :records="daysOff" :reload="() => load(true)" />

        <h2 id="hours-title" class="settings-hours-title" tabindex="-1">{{ t('schedule.title') }}</h2>
        <p class="settings-hours-intro">{{ t('schedule.intro') }}</p>
        <div class="settings-grid">
          <form v-for="worker in ['Roman', 'Evka']" :key="worker" class="glass-panel settings-card" novalidate :aria-labelledby="'hours-' + worker" @submit.prevent="saveWorker(worker)">
            <h3 :id="'hours-' + worker"><span class="worker-dot" :style="{ background: colorOf(worker) }"></span>{{ worker }}</h3>

            <div class="week">
              <div v-for="item in WEEK" :key="item.day" class="week-row" :class="{ 'is-off': !works(worker, item.name) }" role="group" :aria-label="t('days.long.' + item.day)">
                <label class="switch-inline">
                  <input type="checkbox" role="switch" :checked="works(worker, item.name)" :aria-label="t('days.long.' + item.day)" @change="toggleDay(worker, item.name)" />
                  <span class="week-long">{{ t('days.long.' + item.day) }}</span><span class="week-short" aria-hidden="true">{{ t('days.short.' + item.day) }}</span>
                </label>
                <div v-if="works(worker, item.name)" class="hours-fields">
                  <input v-model="workers[worker].hours[item.day].start" class="ctrl ctrl-time" type="time" :aria-label="t('schedule.from', { day: t('days.long.' + item.day) })"
                    :aria-invalid="!hoursOk(worker, item)" @click="openPicker" />
                  <span class="hours-dash" aria-hidden="true">–</span>
                  <input v-model="workers[worker].hours[item.day].end" class="ctrl ctrl-time" type="time" :aria-label="t('schedule.to', { day: t('days.long.' + item.day) })"
                    :aria-invalid="!hoursOk(worker, item)" @click="openPicker" />
                </div>
                <span v-else class="week-off">{{ t('schedule.dayOff') }}</span>
                <small v-if="!hoursOk(worker, item)" class="field-error" role="alert">{{ t('schedule.wrongHours') }}</small>
              </div>
            </div>

            <div class="week-ahead">
              <label :for="'days-ahead-' + worker">{{ t('schedule.daysAhead') }}</label>
              <input :id="'days-ahead-' + worker" v-model.number="workers[worker].days_ahead" class="ctrl" type="number" inputmode="numeric" min="1" max="365" :aria-invalid="!daysAheadOk(worker)" />
              <small v-if="!daysAheadOk(worker)" class="field-error" role="alert">{{ t('schedule.wrongDaysAhead') }}</small>
            </div>

            <p v-if="result[worker]" class="form-error" role="alert">{{ t(result[worker]) }}</p>
            <div class="week-save">
              <span role="status">{{ isDirty(worker) ? t('schedule.changed') : '' }}</span>
              <button v-if="isDirty(worker)" type="button" class="booking-link" :disabled="saving[worker]" @click="discard(worker)">{{ t('schedule.discard') }}</button>
              <button type="submit" class="btn btn-primary-strong" :disabled="!isDirty(worker) || !isValid(worker) || saving[worker]">{{ saving[worker] ? t('common.loading') : t('common.save') }}</button>
            </div>
          </form>
        </div>
      </template>

      <confirm-dialog :open="leaving.open" :title="t('schedule.leaveTitle')" :confirm-label="t('schedule.leave')" :cancel-label="t('schedule.stay')" @confirm="answerLeaving(true)" @close="answerLeaving(false)">
        <p>{{ t('schedule.leaveText') }}</p>
      </confirm-dialog>
    </section>
  `,
});

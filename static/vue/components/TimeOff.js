const { computed, defineComponent, nextTick, reactive, ref } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { addDaysISO, daysBetween, formatPeriod, pluralForm, todayISO } from '../utils/dates.js';
import { useListing } from '../utils/listing.js';
import { byDate, byType, byWorker, groupDays } from '../utils/timeOff.js';
import { section } from '../store.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { DataList, SKINS } from './DataList.js';

const FEW = 6; // up to this many rows nobody needs filters
const NAMED = 8; // lines in the question before deleting

/** Time off of both therapists: overview, adding, deleting and undo. Used by /settings_view/ and /sprava/rozvrh.
 *  `records` are turned_off_days of /api/settings-bootstrap/, `reload` loads them again. */
export const TimeOff = defineComponent({
  name: 'TimeOff',
  components: { ConfirmDialog, DataList },
  props: { records: Array, reload: Function, skin: { type: String, default: 'web' }, lang: String },
  setup(props) {
    const { t, locale } = useI18n();
    const language = computed(() => props.lang || locale.value);
    const tt = (key, params = {}) => t(key, params, { locale: language.value });
    const count = (n) => tt(`days.count.${pluralForm(n)}`, { n });
    const period = (from, to = from) => formatPeriod(from, to, tt, language.value);
    const failure = (error) => localizedBackendMessage(error.data, language.value, tt('timeOff.failed'));
    const colorOf = (worker) => section('therapists', []).find((item) => item.key === worker)?.color || 'var(--brand)';

    const gone = ref(new Set()); // deleted, but `records` have not been loaded again
    const present = computed(() => props.records.filter((item) => !gone.value.has(item.id)));
    const rows = computed(() => groupDays(present.value));
    const today = computed(() => (props.records, todayISO()));

    const list = useListing({
      rows,
      idsOf: (row) => row.ids,
      filters: {
        when: { fallback: 'upcoming', isView: true, options: { upcoming: (row) => row.to >= today.value, past: (row) => row.to < today.value, all: () => true } },
        worker: { fallback: '', options: { Roman: (row) => row.worker === 'Roman', Evka: (row) => row.worker === 'Evka' } },
        type: { fallback: '', options: { whole: (row) => row.whole, part: (row) => !row.whole } },
      },
      sorts: { date: byDate, worker: byWorker, type: byType },
      sortFor: ({ when }) => (when === 'upcoming' ? 'date' : '-date'),
      tie: (a, b) => byDate(a, b) || byWorker(a, b),
    });

    const tools = computed(() => {
      const many = list.isFiltered || list.countOf('when', list.filters.when) > FEW;
      return [
        ...(list.filters.when !== 'upcoming' || rows.value.some((row) => row.to < today.value) ? [{
          name: 'when', label: tt('timeOff.whenLabel'), counted: true,
          options: ['upcoming', 'past', 'all'].map((value) => ({ value, label: tt(`timeOff.${value}`) })),
        }] : []),
        ...(many ? [
          { name: 'worker', label: tt('admin.worker'), fallback: '', options: [{ value: '', label: tt('admin.both') }, { value: 'Roman', label: 'Roman' }, { value: 'Evka', label: 'Evka' }] },
          { name: 'type', label: tt('admin.type'), fallback: '', options: [{ value: 'whole', label: tt('timeOff.whole') }, { value: 'part', label: tt('timeOff.part') }] },
        ] : []),
      ];
    });
    const columns = computed(() => [
      { key: 'date', label: tt('admin.date'), sort: 'date' }, { key: 'worker', label: tt('admin.worker'), sort: 'worker' }, { key: 'type', label: tt('admin.type'), sort: 'type' },
    ]);
    const sorts = computed(() => ['date', '-date', 'worker', '-worker', 'type', '-type']
      .map((value) => ({ value, label: tt(`timeOff.sort.${value.replace('-', '')}${value.startsWith('-') ? 'Down' : ''}`) })));

    const hours = (row) => (row.whole ? tt('timeOff.whole') : row.time_from ? `${row.time_from} – ${row.time_to}` : tt('timeOff.part'));
    const describe = (row) => `${row.worker}: ${period(row.from, row.to)}, ${hours(row).toLowerCase()}${row.repeated ? ` (${tt('timeOff.repeated', { n: 2 })})` : ''}`;
    function relative(row) {
      if (row.from <= today.value && row.to >= today.value) return row.days > 1 ? tt('timeOff.running') : tt('days.today');
      return row.from === addDaysISO(today.value, 1) ? tt('days.tomorrow') : '';
    }

    // What has just happened; it stays until the next action, so there is enough time to undo a deletion.
    // `text` is a function, so a switched language changes it too.
    const notice = reactive({ text: null, undo: '', busy: false });
    const tell = (text, undo = '') => Object.assign(notice, { text, undo, busy: false });

    async function refresh() {
      try {
        await props.reload();
        gone.value = new Set();
      } catch (error) {
        const { text } = notice;
        tell(() => `${text()} ${tt('timeOff.oldList')}`, notice.undo);
      }
    }

    // ---- deleting
    const removal = reactive({ ids: [], busy: false, error: '' });
    const removed = computed(() => {
      const ids = new Set(removal.ids);
      const shown = new Set(list.found.flatMap((row) => row.ids));
      const lines = (items) => {
        const all = groupDays(items);
        const named = all.slice(0, NAMED);
        const rest = all.slice(NAMED).reduce((sum, row) => sum + row.ids.length, 0);
        return [...named.map(describe), ...(rest ? [tt('timeOff.andMore', { days: count(rest) })] : [])];
      };
      const chosen = present.value.filter((item) => ids.has(item.id));
      return { shown: lines(chosen.filter((item) => shown.has(item.id))), hidden: lines(chosen.filter((item) => !shown.has(item.id))) };
    });
    const askRemoval = (ids) => Object.assign(removal, { ids: [...ids], busy: false, error: '' });

    async function remove() {
      removal.busy = true;
      removal.error = '';
      const { ids } = removal;
      const rows = groupDays(present.value.filter((item) => ids.includes(item.id)));
      const label = () => (rows.length === 1 ? describe(rows[0]) : count(ids.length));
      try {
        const response = await fetchJSON('/delete_turned_off_days/', { method: 'DELETE', body: JSON.stringify({ ids }) });
        gone.value = new Set([...gone.value, ...ids]);
        await nextTick();
        const before = () => (response.missing ? ` ${tt('timeOff.alreadyGone', { days: count(response.missing) })}` : '');
        tell(() => (response.deleted ? `${tt('timeOff.deleted', { what: response.missing ? count(response.deleted) : label() })}${before()}` : tt('timeOff.nothingLeft')), response.undo);
        removal.busy = false;
        removal.ids = [];
      } catch (error) {
        removal.busy = false;
        removal.error = failure(error);
      }
    }

    async function undo() {
      notice.busy = true;
      try {
        const response = await fetchJSON('/restore_turned_off_days/', { method: 'POST', body: JSON.stringify({ undo: notice.undo }) });
        tell(() => (response.restored ? tt('timeOff.restored', { days: count(response.restored) }) : tt('timeOff.nothingToRestore')));
        await refresh();
      } catch (error) {
        tell(() => failure(error), error.data?.error_code === 'UNDO_EXPIRED' ? '' : notice.undo);
      }
    }

    // ---- adding
    const form = reactive({ open: false, busy: false, error: '', worker: '', from: '', to: '', whole: true, time_from: '08:00', time_to: '12:00', reservations: [] });
    const errors = reactive({ worker: '', date: '', time: '' });
    const conflicts = ref(null);
    const tomorrow = computed(() => addDaysISO(today.value, 1));

    function openForm() {
      Object.assign(form, { open: true, busy: false, error: '', worker: list.filters.worker, from: tomorrow.value, to: tomorrow.value, whole: true, reservations: [] });
      Object.assign(errors, { worker: '', date: '', time: '' });
    }
    /** Another choice needs another look at the reservations. */
    function set(patch) {
      Object.assign(form, patch, { error: '', reservations: [] });
      if ('worker' in patch) errors.worker = '';
      if ('from' in patch || 'to' in patch) errors.date = '';
      if ('time_from' in patch || 'time_to' in patch || 'whole' in patch) errors.time = '';
    }
    const setFrom = (from) => set({ from, to: !form.to || form.to < from || form.to === form.from ? from : form.to });
    const setDay = (day) => set({ from: day, to: day });
    const formDays = computed(() => (form.from && form.to >= form.from ? daysBetween(form.from, form.to) + 1 : 0));

    function check() {
      errors.worker = form.worker ? '' : tt('timeOff.errorWorker');
      if (!form.from || !form.to) errors.date = tt('timeOff.errorDates');
      else if (form.from < today.value) errors.date = tt('timeOff.errorPast');
      else errors.date = form.to < form.from ? tt('timeOff.errorOrder') : '';
      if (form.whole) errors.time = '';
      else if (!form.time_from || !form.time_to) errors.time = tt('timeOff.errorTimes');
      else errors.time = form.time_to <= form.time_from ? tt('timeOff.errorTimeOrder') : '';
      return !errors.worker && !errors.date && !errors.time;
    }

    async function add() {
      if (!check()) {
        await nextTick();
        document.querySelector('.time-off-form [aria-invalid="true"]')?.focus();
        return;
      }
      form.busy = true;
      form.error = '';
      const workers = form.worker === 'both' ? ['Roman', 'Evka'] : [form.worker];
      try {
        const response = await fetchJSON('/add_turned_off_day/', {
          method: 'POST',
          body: JSON.stringify({
            workers, date_from: form.from, date_to: form.to, whole_day: form.whole, check_reservations: !form.reservations.length,
            time_from: form.whole ? null : form.time_from, time_to: form.whole ? null : form.time_to,
          }),
        });
        const added = { ...form };
        const what = () => `${workers.join(' + ')}: ${period(added.from, added.to)}, ${hours(added).toLowerCase()}`;
        const known = () => (response.existing ? ` ${tt('timeOff.alreadyThere', { days: count(response.existing) })}` : '');
        tell(() => (response.created ? `${tt('timeOff.added', { what: what() })}${known()}` : tt('timeOff.nothingNew')));
        await refresh();
        form.busy = false;
        form.open = false;
      } catch (error) {
        form.busy = false;
        if (error.data?.error_code === 'HAS_RESERVATIONS') {
          form.reservations = error.data.reservations;
          await nextTick();
          conflicts.value?.focus();
          conflicts.value?.scrollIntoView({ block: 'nearest' });
        } else if (error.data?.field in errors) errors[error.data.field] = failure(error);
        else form.error = failure(error);
      }
    }

    // Open the native date/time picker (OS wheel on mobile) from anywhere on the field.
    function openPicker(event) {
      try { event.currentTarget.showPicker(); } catch (e) { /* ignore (not user-activated / unsupported) */ }
    }

    return {
      tt, count, period, colorOf, rows, list, tools, columns, sorts, hours, describe, relative, notice, tell, removal, removed, askRemoval, remove, undo,
      form, errors, conflicts, today, tomorrow, openForm, set, setFrom, setDay, formDays, add, openPicker, css: computed(() => SKINS[props.skin]),
    };
  },
  template: `
    <section class="time-off" :class="'is-' + skin" aria-labelledby="time-off-title">
      <header class="time-off-head">
        <h2 id="time-off-title">{{ tt('timeOff.title') }}</h2>
        <button type="button" :class="css.main" :aria-label="tt('timeOff.add')" @click="openForm"><i class="fa-solid fa-plus" aria-hidden="true"></i> <span class="is-long">{{ tt('timeOff.add') }}</span><span class="is-short">{{ tt('timeOff.addShort') }}</span></button>
      </header>

      <data-list :list="list" :columns="columns" :tools="tools" :sorts="sorts" :label="tt('timeOff.title')" :row-label="describe" :count-label="count" :tt="tt" :skin="skin"
        :selected-label="tt('timeOff.selected', { days: count(list.selected.size) })" :notice="notice.text ? notice.text() : ''">
        <template #date="{ row, child, opened, toggle }">
          <span class="time-off-date">{{ period(row.from, row.to) }}</span>
          <button v-if="row.children.length" type="button" class="time-off-days" :aria-expanded="opened" @click="toggle">
            {{ row.days > 1 ? count(row.days) : tt('timeOff.repeated', { n: row.children.length }) }}<i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
          </button>
          <span v-if="!child && relative(row)" class="time-off-tag is-near">{{ relative(row) }}</span>
          <span v-if="row.repeated && row.days > 1" class="time-off-tag">{{ tt('timeOff.repeatedDay') }}</span>
          <span v-if="row.crossed" class="time-off-tag" :title="tt('timeOff.crossedHint')">{{ tt('timeOff.crossed') }}</span>
        </template>
        <template #worker="{ row }"><span class="worker-dot" :style="{ background: colorOf(row.worker) }"></span>{{ row.worker }}</template>
        <template #type="{ row }"><span class="time-off-type" :class="{ 'is-part': !row.whole }">{{ hours(row) }}</span></template>
        <template #actions="{ row }">
          <button type="button" class="list-icon" :aria-label="tt('timeOff.deleteRow', { what: describe(row) })" :title="tt('common.delete')" @click="askRemoval(row.ids)">
            <i class="fa-solid fa-trash" aria-hidden="true"></i>
          </button>
        </template>
        <template #bar><button type="button" :class="css.danger" @click="askRemoval(list.selected)"><i class="fa-solid fa-trash" aria-hidden="true"></i> {{ tt('common.delete') }}</button></template>
        <template #notice>
          <button v-if="notice.undo" type="button" :class="css.soft" :disabled="notice.busy" @click="undo"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i> {{ tt('timeOff.undo') }}</button>
          <button type="button" class="list-icon" :aria-label="tt('common.close')" @click="tell(null)"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </template>
        <template #empty>
          <p>{{ list.isFiltered ? tt('timeOff.emptyFilter') : list.filters.when === 'past' ? tt('timeOff.emptyPast') : tt('timeOff.empty') }}</p>
          <button v-if="list.isFiltered" type="button" :class="css.soft" @click="list.clearFilters()">{{ tt('list.clearFilters') }}</button>
          <button v-else-if="list.filters.when === 'past'" type="button" :class="css.soft" @click="list.setFilter('when', 'upcoming')">{{ tt('timeOff.showUpcoming') }}</button>
        </template>
      </data-list>

      <confirm-dialog :open="!!removal.ids.length" :title="tt('timeOff.deleteTitle', { days: count(removal.ids.length) })" :confirm-label="tt('common.delete')" :cancel-label="tt('common.cancel')"
        :busy="removal.busy" :busy-label="tt('common.loading')" :close-label="tt('common.close')" :error="removal.error" :skin="skin" fallback=".list-bar button" @confirm="remove" @close="removal.ids = []">
        <ul class="time-off-lines"><li v-for="line in removed.shown" :key="line">{{ line }}</li></ul>
        <template v-if="removed.hidden.length">
          <p class="time-off-hidden">{{ tt('timeOff.hiddenToo') }}</p>
          <ul class="time-off-lines"><li v-for="line in removed.hidden" :key="line">{{ line }}</li></ul>
        </template>
        <p class="time-off-note">{{ tt('timeOff.deleteNote') }}</p>
      </confirm-dialog>

      <confirm-dialog :open="form.open" :title="tt('timeOff.add')" :confirm-label="form.reservations.length ? tt('timeOff.addAnyway') : tt('timeOff.add')" :cancel-label="tt('common.cancel')" tone="main"
        :busy="form.busy" :busy-label="tt('common.loading')" :close-label="tt('common.close')" :error="form.error" :skin="skin" @confirm="add" @close="form.open = false">
        <div class="time-off-form">
          <fieldset>
            <legend>{{ tt('admin.worker') }}</legend>
            <div class="list-seg">
              <label v-for="value in ['Roman', 'Evka', 'both']" :key="value"><input type="radio" name="time-off-worker" :value="value" :checked="form.worker === value"
                :aria-invalid="!!errors.worker" :aria-describedby="errors.worker ? 'time-off-worker-error' : null" @change="set({ worker: value })" /><span>{{ value === 'both' ? tt('admin.both') : value }}</span></label>
            </div>
            <small v-if="errors.worker" id="time-off-worker-error" class="field-error">{{ errors.worker }}</small>
          </fieldset>

          <div class="time-off-pair">
            <label v-for="edge in ['from', 'to']" :key="edge">
              <span>{{ tt('timeOff.' + edge) }}</span>
              <span class="date-field">
                <input class="ctrl date-field-native" type="date" :value="form[edge]" :min="edge === 'to' ? form.from || today : today" :aria-invalid="!!errors.date"
                  :aria-describedby="errors.date ? 'time-off-date-error' : null" @click="openPicker" @change="edge === 'from' ? setFrom($event.target.value) : set({ to: $event.target.value })" />
                <span class="date-field-display" :class="{ 'is-empty': !form[edge] }" aria-hidden="true">{{ form[edge] ? period(form[edge]) : tt('timeOff.pickDate') }}</span>
              </span>
            </label>
          </div>
          <div class="time-off-quick">
            <button v-for="day in [today, tomorrow]" :key="day" type="button" class="list-chip" :aria-pressed="form.from === day && form.to === day" @click="setDay(day)">{{ day === today ? tt('timeOff.today') : tt('timeOff.tomorrow') }}</button>
            <span v-if="formDays > 1">{{ tt('timeOff.together', { days: count(formDays) }) }}</span>
          </div>
          <small v-if="errors.date" id="time-off-date-error" class="field-error">{{ errors.date }}</small>

          <fieldset>
            <legend>{{ tt('timeOff.extent') }}</legend>
            <div class="list-seg">
              <label v-for="whole in [true, false]" :key="String(whole)"><input type="radio" name="time-off-type" :checked="form.whole === whole" @change="set({ whole })" /><span>{{ whole ? tt('timeOff.whole') : tt('timeOff.part') }}</span></label>
            </div>
          </fieldset>
          <div v-if="!form.whole" class="time-off-pair">
            <label v-for="edge in ['time_from', 'time_to']" :key="edge">
              <span>{{ tt('timeOff.' + edge) }}</span>
              <input class="ctrl ctrl-time" type="time" :value="form[edge]" :aria-invalid="!!errors.time" :aria-describedby="errors.time ? 'time-off-time-error' : null"
                @click="openPicker" @input="set({ [edge]: $event.target.value })" />
            </label>
          </div>
          <small v-if="errors.time" id="time-off-time-error" class="field-error">{{ errors.time }}</small>

          <div v-if="form.reservations.length" ref="conflicts" class="time-off-conflicts" role="alert" tabindex="-1">
            <strong>{{ tt('timeOff.reservations', { n: form.reservations.length }) }}</strong>
            <ul>
              <li v-for="r in form.reservations" :key="r.id"><b>{{ period(r.date) }}, {{ r.time_from }} – {{ r.time_to }}</b> {{ r.name_surname }} <span>({{ r.worker }}{{ r.waiting ? ', ' + tt('timeOff.waiting') : '' }})</span></li>
            </ul>
            <p>{{ tt('timeOff.reservationsNote') }}</p>
          </div>
        </div>
      </confirm-dialog>
    </section>
  `,
});

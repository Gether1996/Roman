const { defineComponent, reactive, ref, computed, watch, onMounted, onBeforeUnmount } = Vue;

import { api, nowISO, todayISO } from '../ui.js';
import { adminComponents } from '../components.js';
import { store } from '../../store.js';
import { LoadFailed } from '../../components/LoadFailed.js';
import { loadFullCalendar } from '../../utils/assets.js';
import { eventContent, foldMorning, isPhoneCalendar, readCalendar, shortTitle, whenParts } from '../../utils/calendar.js';

const VIEW_KEY = 'adm_calendar_view';
const WORKER_KEY = 'adm_calendar_worker';

function readPref(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
}
function writePref(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
}

export const CalendarView = defineComponent({
  name: 'CalendarView',
  components: { ...adminComponents, LoadFailed },
  setup() {
    const router = VueRouter.useRouter();
    const root = ref(null);
    const worker = ref(readPref(WORKER_KEY, ''));
    const showCancelled = ref(false);
    const title = ref('');
    const view = ref('');
    const phone = ref(isPhoneCalendar());
    const filtersOpen = ref(false);
    const onToday = ref(true);
    const hint = reactive({ empty: false, next: '', folded: false });
    let calendar = null;
    const busy = ref(false);
    const failed = ref(false);
    let known = ''; // the next reservation after the loaded days
    let lastFetch = 0;
    let wholeDay = false; // the free morning was unfolded

    const therapists = computed(() => store.content?.therapists || []);
    const colorOf = (key) => therapists.value.find((therapist) => therapist.key === key)?.color || '#0f7e7a';

    const views = [
      { key: 'timeGridDay', label: 'Deň' },
      { key: 'timeGridWeek', label: 'Týždeň' },
      { key: 'dayGridMonth', label: 'Mesiac' },
      { key: 'listWeek', label: 'Agenda' },
    ];

    // On a phone the agenda starts today, not with the days of the week that are over
    const viewFor = (key) => (phone.value && key === 'listWeek' ? 'agenda' : key);
    const sizeOptions = () => (phone.value
      ? { height: 'auto', contentHeight: 'auto', allDaySlot: false, slotLabelFormat: { hour: 'numeric', hour12: false } }
      : { height: 'auto', contentHeight: 720, allDaySlot: true, slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false } });

    function changeView(key) {
      wholeDay = false;
      calendar?.changeView(viewFor(key));
      writePref(VIEW_KEY, key);
    }

    function readDays() {
      if (!calendar) return;
      const { view: open } = calendar;
      const now = nowISO().slice(0, 16);
      title.value = phone.value ? shortTitle(open, 'sk') : open.title;
      view.value = open.type === 'agenda' ? 'listWeek' : open.type;
      onToday.value = open.currentStart <= new Date(now) && new Date(now) < open.currentEnd;
      if (busy.value) { // nothing is known about these days yet
        hint.empty = false;
        return;
      }
      const state = readCalendar(calendar, now, known);
      hint.folded = foldMorning(calendar, state, phone.value && !wholeDay);
      hint.empty = state.empty;
      hint.next = state.next;
    }
    const readSoon = () => setTimeout(readDays);

    function move(step) {
      wholeDay = false;
      calendar?.[step]();
    }

    function showMorning() {
      wholeDay = true;
      readDays();
    }

    const nextLabel = computed(() => {
      if (!hint.next) return '';
      const { day, time } = whenParts(hint.next, 'sk');
      return `Ďalšia rezervácia: ${day} o ${time}`;
    });

    function refetch() {
      calendar?.refetchEvents();
    }

    async function fetchEvents(info, success, failure) {
      const params = new URLSearchParams({ start: info.startStr.slice(0, 10), end: info.endStr.slice(0, 10) });
      if (worker.value) params.set('worker', worker.value);
      if (showCancelled.value) params.set('cancelled', '1');
      lastFetch += 1;
      const thisFetch = lastFetch;
      try {
        const data = await api.get(`/api/admin/calendar/?${params}`);
        if (thisFetch === lastFetch) {
          known = data.next || '';
          failed.value = false;
        }
        success(data.events || []);
      } catch (error) {
        if (thisFetch === lastFetch) {
          failed.value = true;
          store.checkAccess(error);
        }
        failure(error);
      }
    }

    async function init() {
      busy.value = true;
      try {
        await loadFullCalendar();
        failed.value = false;
      } catch (error) {
        failed.value = true;
        return;
      } finally {
        busy.value = false;
      }
      if (!root.value) return; // the admin has left meanwhile
      const initial = viewFor(readPref(VIEW_KEY, phone.value ? 'listWeek' : 'timeGridWeek'));
      const listDay = { listDayFormat: { weekday: 'long', day: 'numeric', month: 'numeric' }, listDaySideFormat: false };
      calendar = new window.FullCalendar.Calendar(root.value, {
        locale: 'sk',
        firstDay: 1,
        // Always show Slovak wall-clock time, even if the device is set to another time zone:
        // events are naive local times and "now" is computed for Europe/Bratislava.
        now: () => nowISO(),
        initialView: initial,
        headerToolbar: false,
        ...sizeOptions(),
        views: { agenda: { type: 'list', duration: { days: 7 }, ...listDay }, listWeek: listDay },
        slotMinTime: '07:00:00',
        slotMaxTime: '22:00:00',
        slotDuration: '00:30:00',
        eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
        scrollTime: '08:00:00',
        allDayText: 'celý deň',
        nowIndicator: true,
        dayMaxEvents: 4,
        navLinks: true,
        noEventsText: 'V tomto období nie sú žiadne rezervácie.',
        buttonText: { today: 'Dnes' },
        events: fetchEvents,
        selectable: true,
        selectMirror: true,
        datesSet: readSoon,
        eventsSet: readSoon,
        loading(state) {
          busy.value = state;
          readSoon();
        },
        windowResize() {
          if (isPhoneCalendar() === phone.value) return;
          phone.value = !phone.value;
          Object.entries(sizeOptions()).forEach(([option, value]) => calendar.setOption(option, value));
          calendar.changeView(viewFor(view.value));
        },
        dayHeaderContent: (arg) => (phone.value && arg.view.type === 'timeGridWeek' ? arg.text.replace(/\s*\d+\.$/, '') : arg.text), // "ut 29."
        moreLinkContent: (arg) => (phone.value ? `+${arg.num}` : arg.text),
        eventClassNames(arg) {
          return arg.event.extendedProps.status_key === 'cancelled' ? ['is-cancelled'] : [];
        },
        eventContent(arg) {
          const props = arg.event.extendedProps;
          if (props.type === 'off') return undefined;
          if (arg.view.type === 'agenda' || arg.view.type.startsWith('list')) {
            const span = document.createElement('span');
            span.textContent = `${arg.event.title} · ${props.worker} · ${props.massage_name || 'Masáž'}${props.status_key === 'pending' ? ' (čaká na schválenie)' : props.status_key === 'cancelled' ? ' (zrušená)' : ''}`;
            return { domNodes: [span] };
          }
          return eventContent(arg, props.worker, props.status_key === 'pending', colorOf(props.worker));
        },
        eventClick(info) {
          if (info.event.extendedProps.type === 'reservation') {
            router.push(`/sprava/rezervacie/${info.event.id}`);
          }
        },
        select(info) {
          if (info.view.type === 'dayGridMonth') {
            calendar.changeView('timeGridDay', info.startStr);
            return;
          }
          const date = info.startStr.slice(0, 10);
          const time = info.allDay ? '' : info.startStr.slice(11, 16);
          if (date < todayISO()) return;
          router.push({ path: '/sprava/rezervacie/nova', query: { date, ...(time ? { time } : {}), ...(worker.value ? { worker: worker.value } : {}) } });
        },
      });
      calendar.render();
    }

    const retry = () => (calendar ? refetch() : init());
    watch(failed, (value) => { if (!value) calendar?.updateSize(); }, { flush: 'post' }); // it was hidden

    watch([worker, showCancelled], () => {
      writePref(WORKER_KEY, worker.value);
      refetch();
    });

    onMounted(init);
    onBeforeUnmount(() => {
      calendar?.destroy();
      calendar = null;
    });

    return { root, busy, failed, retry, worker, showCancelled, title, view, views, therapists, changeView, phone, filtersOpen, onToday, hint, nextLabel, showMorning,
      activeFilters: computed(() => (worker.value ? 1 : 0) + (showCancelled.value ? 1 : 0)),
      openNext: () => { wholeDay = false; calendar?.gotoDate(hint.next.slice(0, 10)); },
      prev: () => move('prev'), next: () => move('next'), today: () => move('today') };
  },
  template: `
    <div>
      <a-page-head class="adm-cal-page-head" title="Kalendár" subtitle="Kliknutím na rezerváciu otvoríte detail, kliknutím (alebo potiahnutím) do voľného miesta vytvoríte novú rezerváciu.">
        <router-link class="adm-btn is-primary" to="/sprava/rezervacie/nova"><i class="fa-solid fa-plus"></i> Nová rezervácia</router-link>
      </a-page-head>

      <div class="adm-card adm-cal-card">
        <template v-if="phone">
          <div class="cal-bar">
            <button type="button" class="cal-bar-button" aria-label="Predchádzajúce" @click="prev"><i class="fa-solid fa-chevron-left"></i></button>
            <strong aria-live="polite">{{ title }}</strong>
            <button type="button" class="cal-bar-button" aria-label="Nasledujúce" @click="next"><i class="fa-solid fa-chevron-right"></i></button>
            <button v-if="!onToday" type="button" class="cal-bar-button" @click="today">Dnes</button>
            <button type="button" class="cal-bar-button" :aria-expanded="filtersOpen" aria-controls="cal-filters" @click="filtersOpen = !filtersOpen">Filtre<b v-if="activeFilters" class="adm-nav-badge">{{ activeFilters }}</b></button>
          </div>
          <div class="adm-btn-group is-wide">
            <button v-for="v in views" :key="v.key" :class="{ active: view === v.key }" :aria-pressed="view === v.key" @click="changeView(v.key)">{{ v.label }}</button>
          </div>
        </template>
        <div v-else class="adm-toolbar" style="margin-bottom:.8rem">
          <div class="adm-btn-group">
            <button @click="prev" aria-label="Predchádzajúce"><i class="fa-solid fa-chevron-left"></i></button>
            <button @click="today">Dnes</button>
            <button @click="next" aria-label="Nasledujúce"><i class="fa-solid fa-chevron-right"></i></button>
          </div>
          <strong style="font-size:1.1rem;text-transform:capitalize;flex:1;min-width:180px">{{ title }}</strong>
          <div class="adm-btn-group">
            <button v-for="v in views" :key="v.key" :class="{ active: view === v.key }" @click="changeView(v.key)">{{ v.label }}</button>
          </div>
        </div>
        <div v-show="!phone || filtersOpen" id="cal-filters" class="adm-toolbar" style="margin-bottom:.8rem">
          <div class="adm-btn-group">
            <button :class="{ active: !worker }" @click="worker = ''">Obaja</button>
            <button v-for="t in therapists" :key="t.key" :class="{ active: worker === t.key }" @click="worker = t.key">
              <span class="adm-dot" :style="{ background: t.color }"></span> {{ t.key }}
            </button>
          </div>
          <a-checkbox v-model="showCancelled">Zobraziť zrušené</a-checkbox>
          <div class="adm-legend">
            <span v-for="t in therapists" :key="t.key"><span class="adm-dot" :style="{ background: t.color }"></span> {{ t.key }}</span>
            <span><i class="cal-dot is-waiting"></i> čaká na schválenie (pruh = terapeut)</span>
            <span><span class="adm-dot" style="background:#94a3b8;opacity:.6"></span> voľno</span>
          </div>
        </div>
        <load-failed v-if="failed" skin="panel" :busy="busy" @retry="retry" />
        <div v-else-if="hint.empty" class="cal-next">
          <span>Žiadna rezervácia.</span>
          <button v-if="hint.next" type="button" class="booking-link" @click="openNext">{{ nextLabel }}</button>
          <span v-else>Ďalšia rezervácia zatiaľ nie je.</span>
        </div>
        <button v-if="hint.folded && !failed" type="button" class="cal-morning" @click="showMorning"><i class="fa-solid fa-chevron-up" aria-hidden="true"></i> Zobraziť od 7:00</button>
        <div v-show="!failed" class="adm-calendar"><div ref="root"></div></div>
      </div>
    </div>
  `,
});

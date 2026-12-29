const { defineComponent, ref, reactive, computed, watch, nextTick, onMounted } = Vue;
const { useI18n } = VueI18n;

import {
  api, ui, tellToCall, toast, toastApproved, toastEmailed, toastError, toastRefused, confirmDialog, promptDialog, errorMessage,
  fmtDate, fmtDateTime, relativeDay, weekday, nowISO, shortDate, todayISO, addDaysISO, plural, formatPrice, minutesLabel, STATUS_META,
} from '../ui.js';
import { adminComponents } from '../components.js';
import { loadContent, contentState } from '../useContent.js';
import { store } from '../../store.js';
import { ClientPicker } from '../../components/ClientPicker.js';
import { addMinutes, mayFit, startsFor } from '../../utils/booking.js';
import { lastChoice, useClientChoice } from '../../utils/clients.js';
import { phoneHref } from '../../utils/formatters.js';
import { weeksAfter } from '../../utils/nextVisit.js';
import { LoadFailed } from '../../components/LoadFailed.js';
import { HistoryEntry } from './HistoryView.js';

/* ------------------------------------------------------------------ detail */
const ReservationDetail = defineComponent({
  name: 'ReservationDetail',
  components: { ...adminComponents, HistoryEntry },
  props: { id: { type: [String, Number], required: true } },
  emits: ['close', 'changed'],
  setup(props, { emit }) {
    const loading = ref(true);
    const reservation = ref(null);
    const history = ref([]);
    const notes = ref([]); // from the last visits, the server chooses them
    const editing = ref(false);
    const saving = ref(false);
    const form = reactive({});
    const conflicts = ref([]);
    const changes = ref([]);
    const changesOpen = ref(false);

    async function loadChanges() {
      try {
        const data = await api.get(`/api/admin/history/?object_type=Reservation&object_id=${props.id}&per_page=100`);
        changes.value = data.entries || [];
      } catch (e) { changes.value = []; }
    }

    const services = computed(() => (contentState.content?.services || []));
    const workerColors = computed(() => Object.fromEntries((store.content?.therapists || []).map((t) => [t.key, t.color])));

    async function load() {
      loading.value = true;
      try {
        const data = await api.get(`/api/admin/reservations/${props.id}/`);
        reservation.value = data.reservation;
        history.value = data.history || [];
        notes.value = data.notes || [];
        loadChanges();
      } catch (error) {
        toastError(error, 'Rezerváciu sa nepodarilo načítať.');
        emit('close');
      } finally {
        loading.value = false;
      }
    }

    function startEdit() {
      const r = reservation.value;
      Object.assign(form, {
        date: r.date, time_from: r.time_from, duration: r.duration, worker: r.worker,
        massage_name: r.massage_name, name_surname: r.name_surname, email: r.email, phone_number: r.phone_number,
        special_request: r.special_request, personal_note: r.personal_note, notify: !!r.email,
      });
      conflicts.value = [];
      untouched = JSON.stringify(form);
      editing.value = true;
    }
    let untouched = '';
    const dirty = computed(() => editing.value && JSON.stringify(form) !== untouched);

    function pickService(event) {
      const service = services.value.find((s) => s.id === event.target.value);
      if (!service) return;
      form.massage_name = service.backend_name;
      form.duration = service.duration;
    }

    const moved = computed(() => editing.value && reservation.value && (
      form.date !== reservation.value.date || form.time_from !== reservation.value.time_from
      || Number(form.duration) !== reservation.value.duration || form.worker !== reservation.value.worker));
    // Nobody gets an e-mail about what is over
    const movedAhead = computed(() => moved.value && `${form.date}T${form.time_from}` > nowISO());

    const over = computed(() => !!reservation.value?.is_past);
    const isState = (key) => reservation.value?.status_key === key;
    const canFollow = computed(() => isState('approved') || (over.value && isState('pending')));
    const canMiss = computed(() => isState('approved') && reservation.value.start <= nowISO());
    const missing = ref(false);

    async function setNoShow(value) {
      missing.value = true;
      try {
        reservation.value = (await api.post(`/api/admin/reservations/${props.id}/no-show/`, { value })).reservation;
        toast(value ? '„Neprišiel“ je v internej poznámke, nabudúce to uvidíte.' : '„Neprišiel“ je z poznámky preč.');
        loadChanges();
        emit('changed');
      } catch (error) {
        toastError(error);
      } finally {
        missing.value = false;
      }
    }

    async function save(force = false) {
      saving.value = true;
      try {
        const data = await api.post(`/api/admin/reservations/${props.id}/update/`, { ...form, force });
        reservation.value = data.reservation;
        editing.value = false;
        conflicts.value = [];
        toastEmailed('Zmeny boli uložené.', data, data.reservation.phone_number);
        emit('changed');
      } catch (error) {
        if (error.status === 409) {
          conflicts.value = error.data?.conflicts || [];
        }
        toastError(error, 'Uloženie zlyhalo.');
      } finally {
        saving.value = false;
      }
    }

    async function approve() {
      const r = reservation.value;
      const question = over.value ? { title: 'Označiť ako schválenú?', text: 'Termín už prebehol, klientovi nič neodíde.', confirm: 'Označiť' }
        : { title: 'Schváliť rezerváciu?', text: r.email ? `Klientovi príde potvrdenie na ${r.email}.` : 'Rezervácia nemá e-mail, klient nedostane potvrdenie.', confirm: 'Schváliť' };
      try {
        const response = await confirmDialog({ ...question, run: () => api.post('/approve_reservation/', { id: r.id }) });
        if (!response) return;
        toastApproved(response, r.phone_number);
      } catch (error) { toastRefused(error); }
      await load(); // also after a refusal: somebody else was faster
      emit('changed');
    }

    async function cancel() {
      const r = reservation.value;
      const past = over.value;
      const question = past ? {
        title: 'Označiť ako zrušenú?', label: 'Dôvod (nepovinné). Termín už prebehol, klientovi e-mail neodíde.', confirm: 'Označiť', cancel: 'Späť', textarea: true, maxLength: 254,
      } : {
        title: 'Zrušiť rezerváciu?',
        label: r.email ? 'Správa pre klienta – príde mu e-mailom (nepovinné)' : 'Dôvod zrušenia (nepovinné)',
        confirm: 'Zrušiť rezerváciu', cancel: 'Späť', textarea: true, maxLength: 254,
      };
      let response;
      const save = async (note) => { response = await api.del('/deactivate_reservation_by_admin/', { id: r.id, note }); return response; };
      try {
        if (await promptDialog({ ...question, danger: true, save }) === null) return;
        toastEmailed(past ? 'Rezervácia je označená ako zrušená.' : 'Rezervácia bola zrušená, termín je opäť voľný.', response, r.phone_number);
      } catch (error) { toastError(error); }
      await load(); // also after a refusal: the client was faster
      emit('changed');
    }

    async function remove() {
      const r = reservation.value;
      const question = { title: 'Natrvalo vymazať rezerváciu?', text: `${r.name_surname}, ${fmtDate(r.date)} ${r.time_from}. Túto akciu nie je možné vrátiť. Ak chcete len uvoľniť termín, použite radšej „Zrušiť“.`, confirm: 'Vymazať natrvalo', danger: true };
      try {
        if (!(await confirmDialog({ ...question, run: () => api.del('/delete_reservation/', { id: r.id }) }))) return;
        toast('Rezervácia bola vymazaná.');
        emit('changed');
        emit('close');
      } catch (error) { toastError(error); }
    }

    async function resend() {
      const r = reservation.value;
      if (!r.email) return;
      try {
        const data = await confirmDialog({ title: 'Znovu odoslať potvrdenie?', text: `Potvrdzovací e-mail sa odošle na ${r.email}.`, confirm: 'Odoslať', run: () => api.post('/resend_confirmation/', { id: r.id }) });
        if (!data) return;
        toast(data.message_sk || 'Potvrdenie bolo odoslané.');
      } catch (error) {
        toastError(error);
        load();
      }
    }

    async function editNote() {
      const r = reservation.value;
      try {
        const note = await promptDialog({
          title: 'Interná poznámka', label: 'Vidíte ju len vy, klient nie.', value: r.personal_note || '', textarea: true, maxLength: 0,
          save: (text) => api.post('/add_personal_note/', { id: r.id, note: text }),
        });
        if (note === null) return;
        r.personal_note = note.trim();
        toast('Poznámka bola uložená.');
        emit('changed');
      } catch (error) { toastError(error); }
    }

    loadContent().catch(() => null);
    onMounted(load);

    return {
      loading, reservation, history, notes, editing, dirty, saving, form, conflicts, services, workerColors, movedAhead, changes, changesOpen,
      over, canFollow, canMiss, missing, setNoShow, phoneHref,
      startEdit, pickService, save, approve, cancel, remove, resend, editNote,
      fmtDate, fmtDateTime, relativeDay, weekday, minutesLabel, formatPrice, STATUS_META, durations: [30, 45, 60, 75, 90, 105, 120, 150, 180],
    };
  },
  template: `
    <a-modal :title="editing ? 'Upraviť rezerváciu' : 'Detail rezervácie'" wide :dirty="dirty" @close="$emit('close')">
      <div v-if="loading" class="adm-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>
      <template v-else-if="reservation">
        <template v-if="!editing">
          <div style="display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;margin-bottom:1rem">
            <span class="adm-badge" :class="STATUS_META[reservation.status_key].cls"><i class="fa-solid" :class="STATUS_META[reservation.status_key].icon"></i> {{ STATUS_META[reservation.status_key].label }}</span>
            <span v-if="reservation.is_past" class="adm-badge is-muted">Prebehla</span>
            <span v-if="reservation.has_account" class="adm-badge is-blue"><i class="fa-solid fa-user-check"></i> Registrovaný klient</span>
            <template v-if="canMiss">
              <span v-if="reservation.no_show" class="adm-badge is-missed"><i class="fa-solid fa-user-xmark"></i> Neprišiel</span>
              <button type="button" class="adm-btn is-soft is-sm" :disabled="missing" @click="setNoShow(!reservation.no_show)">{{ reservation.no_show ? 'Vrátiť späť' : 'Neprišiel' }}</button>
            </template>
          </div>
          <dl class="adm-detail-grid">
            <dt>Termín</dt><dd>{{ weekday(reservation.date) }} {{ fmtDate(reservation.date) }}, {{ reservation.time_from }} – {{ reservation.time_to }} <span class="adm-muted">({{ minutesLabel(reservation.duration) }})</span></dd>
            <dt>Terapeut</dt><dd><span class="adm-dot" :style="{ background: workerColors[reservation.worker] }"></span> {{ reservation.worker }}</dd>
            <dt>Služba</dt><dd>{{ reservation.massage_name || '–' }}</dd>
            <dt>Klient</dt><dd>{{ reservation.name_surname }}</dd>
            <dt>Telefón</dt><dd><a v-if="reservation.phone_number" :href="phoneHref(reservation.phone_number)">{{ reservation.phone_number }}</a><span v-else>–</span></dd>
            <dt>E-mail</dt><dd><a v-if="reservation.email" :href="'mailto:' + reservation.email">{{ reservation.email }}</a><span v-else>–</span></dd>
          </dl>

          <section v-if="notes.length" class="adm-past-notes" aria-labelledby="adm-past-notes-title">
            <h4 id="adm-past-notes-title">Z minulých návštev</h4>
            <ul>
              <li v-for="n in notes" :key="n.id">
                <div class="adm-past-notes-head">
                  <router-link :to="'/sprava/rezervacie/' + n.id" replace :aria-label="'Otvoriť rezerváciu ' + fmtDate(n.date)">{{ fmtDate(n.date) }}</router-link>
                  <span v-if="n.name">{{ n.name }}</span>
                  <span v-if="n.no_show" class="adm-badge is-missed">Neprišiel</span>
                </div>
                <p v-if="n.personal_note">{{ n.personal_note }}</p>
                <p v-if="n.special_request" class="is-client"><span>Klient:</span> {{ n.special_request }}</p>
              </li>
            </ul>
          </section>

          <dl class="adm-detail-grid">
            <dt>Poznámka klienta</dt><dd>{{ reservation.special_request || '–' }}</dd>
            <dt>Interná poznámka</dt><dd>{{ reservation.personal_note || '–' }} <button class="adm-icon-btn" title="Upraviť poznámku" aria-label="Upraviť internú poznámku" @click="editNote"><i class="fa-solid fa-pen"></i></button></dd>
            <template v-if="reservation.cancellation_reason"><dt>Dôvod zrušenia</dt><dd>{{ reservation.cancellation_reason }}</dd></template>
            <dt>Vytvorená</dt><dd>{{ fmtDateTime(reservation.created_at) }}</dd>
            <template v-if="reservation.updated_at && reservation.updated_at !== reservation.created_at"><dt>Upravená</dt><dd>{{ fmtDateTime(reservation.updated_at) }}</dd></template>
            <template v-if="reservation.consent_at"><dt>Súhlas s podmienkami</dt><dd>{{ fmtDateTime(reservation.consent_at) }}</dd></template>
          </dl>
          <p v-if="over && reservation.status_key !== 'cancelled'" class="adm-fix">Stav nie je správny?
            <button v-if="reservation.status_key === 'pending'" type="button" @click="approve">Označiť ako schválenú</button>
            <button type="button" @click="cancel">Označiť ako zrušenú</button>
          </p>

          <template v-if="changes.length">
            <hr class="adm-divider" />
            <button type="button" class="adm-subtitle adm-hist-section-toggle" @click="changesOpen = !changesOpen">
              <i class="fa-solid fa-clock-rotate-left"></i> História tejto rezervácie ({{ changes.length }})
              <i class="fa-solid" :class="changesOpen ? 'fa-chevron-up' : 'fa-chevron-down'"></i>
            </button>
            <div v-if="changesOpen">
              <history-entry v-for="entry in changes" :key="entry.id" :entry="entry" compact show-date />
            </div>
          </template>

          <template v-if="history.length">
            <hr class="adm-divider" />
            <p class="adm-subtitle">Ďalšie rezervácie tohto klienta ({{ history.length }})</p>
            <div class="adm-rows">
              <router-link v-for="h in history" :key="h.id" :to="'/sprava/rezervacie/' + h.id" replace class="adm-row is-clickable adm-visit">
                <span class="adm-row-time">{{ fmtDate(h.date) }}<small>{{ h.time_from }}</small></span>
                <span class="adm-row-main"><strong v-if="!h.same_name">{{ h.name_surname }}</strong><span>{{ h.worker }} · {{ h.massage_name || 'Masáž' }}</span></span>
                <span v-if="h.no_show" class="adm-badge is-missed">Neprišiel</span>
                <span v-else class="adm-badge" :class="STATUS_META[h.status_key].cls">{{ STATUS_META[h.status_key].label }}</span>
                <i class="fa-solid fa-chevron-right" aria-hidden="true"></i>
              </router-link>
            </div>
          </template>
        </template>

        <template v-else>
          <div v-if="conflicts.length" class="adm-alert is-warning">
            <i class="fa-solid fa-triangle-exclamation"></i>
            <div>
              V tomto čase (vrátane prestávky medzi masážami) už je iná rezervácia:
              <div v-for="c in conflicts" :key="c.id"><b>{{ c.time_from }}–{{ c.time_to }}</b> {{ c.name_surname }} ({{ c.worker }})</div>
              <button class="adm-btn is-warning is-sm" style="margin-top:.5rem" @click="save(true)">Uložiť napriek tomu</button>
            </div>
          </div>
          <div class="adm-grid-3">
            <a-field label="Dátum"><date-input v-model="form.date" /></a-field>
            <a-field label="Začiatok"><time-input v-model="form.time_from" /></a-field>
            <a-field label="Dĺžka">
              <a-select v-model="form.duration" :options="(durations.includes(Number(form.duration)) ? durations : [Number(form.duration), ...durations]).map(d => ({ value: d, label: minutesLabel(d) }))" />
            </a-field>
          </div>
          <div class="adm-grid-2">
            <a-field label="Terapeut">
              <a-select v-model="form.worker" :options="['Roman', 'Evka'].map(w => ({ value: w, label: w, color: workerColors[w] }))" />
            </a-field>
            <a-field label="Služba" hint="Výberom zo zoznamu sa nastaví aj dĺžka.">
              <input v-model="form.massage_name" type="text" maxlength="250" />
            </a-field>
          </div>
          <div class="adm-chip-row" style="margin:-.4rem 0 1rem">
            <button v-for="s in services.filter(s => s.workers.includes(form.worker))" :key="s.id" type="button" class="adm-chip" :class="{ active: form.massage_name === s.backend_name }"
                    @click="form.massage_name = s.backend_name; form.duration = s.duration">{{ s.name.sk || s.backend_name }}</button>
          </div>
          <div class="adm-grid-3">
            <a-field label="Meno a priezvisko" required><input v-model="form.name_surname" type="text" maxlength="150" /></a-field>
            <a-field label="E-mail"><input v-model.trim="form.email" type="email" maxlength="254" /></a-field>
            <a-field label="Telefón"><input v-model.trim="form.phone_number" type="tel" maxlength="20" /></a-field>
          </div>
          <div class="adm-grid-2">
            <a-field label="Poznámka klienta"><textarea v-model="form.special_request" rows="2" maxlength="200"></textarea></a-field>
            <a-field label="Interná poznámka"><textarea v-model="form.personal_note" rows="2" maxlength="200"></textarea></a-field>
          </div>
          <a-toggle v-if="movedAhead && form.email" v-model="form.notify" label="Poslať klientovi e-mail o zmene termínu" hint="E-mail obsahuje nový termín a pozvánku do kalendára." />
        </template>
      </template>

      <template #footer>
        <template v-if="reservation && !editing">
          <button class="adm-btn is-ghost is-danger" @click="remove"><i class="fa-solid fa-trash"></i><span class="hide-sm"> Vymazať</span></button>
          <span style="flex:1"></span>
          <button v-if="reservation.email && reservation.status_key === 'approved' && !over" class="adm-btn is-soft" @click="resend" title="Znovu odoslať potvrdzovací e-mail"><i class="fa-solid fa-paper-plane"></i><span class="hide-sm"> Poslať potvrdenie</span></button>
          <button v-if="reservation.status_key !== 'cancelled' && !over" class="adm-btn is-soft is-danger" @click="cancel"><i class="fa-solid fa-ban"></i> Zrušiť</button>
          <button class="adm-btn is-soft" @click="startEdit"><i class="fa-solid fa-pen"></i> Upraviť</button>
          <button v-if="reservation.status_key === 'pending' && !over" class="adm-btn is-primary" @click="approve"><i class="fa-solid fa-check"></i> Schváliť</button>
          <router-link v-if="canFollow" class="adm-btn is-primary" :to="{ path: '/sprava/rezervacie/nova', query: { po: reservation.id } }"><i class="fa-solid fa-calendar-plus"></i> Ďalší termín</router-link>
        </template>
        <template v-else-if="editing">
          <button class="adm-btn is-soft" @click="editing = false">Späť</button>
          <button class="adm-btn is-primary" :disabled="saving" @click="save(false)"><i class="fa-solid" :class="saving ? 'fa-spinner fa-spin' : 'fa-floppy-disk'"></i> Uložiť</button>
        </template>
      </template>
    </a-modal>
  `,
});

/* ------------------------------------------------------------ new booking */
const NewReservation = defineComponent({
  name: 'NewReservation',
  components: { ...adminComponents, ClientPicker, LoadFailed },
  emits: ['close', 'created', 'open'],
  setup(props, { emit }) {
    const { t } = useI18n();
    const route = VueRouter.useRoute();
    const preset = route.query || {};
    // "Ďalší termín": ?po=<number of the reservation>, never the name or contact in the address
    const sourceId = /^\d+$/.test(preset.po || '') ? preset.po : '';
    const form = reactive({
      worker: ['Roman', 'Evka'].includes(preset.worker) ? preset.worker : 'Roman',
      date: /^\d{4}-\d{2}-\d{2}$/.test(preset.date || '') ? preset.date : (sourceId ? '' : todayISO()),
      time: '', serviceId: '', massage_name: '', duration: 60,
      name_surname: '', email: '', phone: '', note: '',
    });
    const slots = ref([]);
    const slotsLoading = ref(false);
    const slotsKnown = ref(false);
    const dayNote = ref('');
    let dateChosen = !!(preset.date || sourceId);
    let slotsRequest = 0;
    const saving = ref(false);
    const error = ref('');

    const services = computed(() => (contentState.content?.services || []).filter((s) => s.workers.includes(form.worker)));
    const timeEnd = computed(() => (/^\d{2}:\d{2}$/.test(form.time) ? addMinutes(form.time, form.duration || 0) : ''));

    /* Client: found in the list or a new one */
    const clients = ref([]);
    const clientsLoading = ref(false);
    const clientsFailed = ref(false);
    const clientError = ref('');
    const { client, clientQuery, contactOpen, pickClient, newClient, editContact, clearClient } = useClientChoice(form, 'adm-client-name');
    const lastTime = computed(() => lastChoice(client.value, contentState.content?.services || [], contentState.content?.therapists || []));
    const lastTimeText = computed(() => (lastTime.value ? `${lastTime.value.service.name.sk || lastTime.value.service.backend_name} · ${lastTime.value.worker}` : ''));
    const repeated = computed(() => !!lastTime.value && form.worker === lastTime.value.worker && form.serviceId === lastTime.value.service.id);
    watch(client, () => { clientError.value = ''; });

    async function loadClients() {
      clientsLoading.value = true;
      clientsFailed.value = false;
      try {
        clients.value = (await api.get('/api/reservation-bootstrap/')).user_options || [];
      } catch (e) {
        clientsFailed.value = true;
      }
      clientsLoading.value = false;
    }

    /* The next appointment after a visit: only the week is left to choose */
    const source = ref(null);
    const sourceFailed = ref(false);
    const sourceLoading = ref(!!sourceId);
    const savedContact = ref(null);
    const serviceOpen = ref(!sourceId);
    const retired = ref(''); // its service is not offered any more
    const wantedTime = ref('');
    const plan = computed(() => (source.value ? weeksAfter(source.value.date, todayISO()) : null));
    const weekLabel = (n) => (n === 1 ? 'o týždeň' : `o ${n} týždne`);

    async function loadSource() {
      sourceLoading.value = true;
      sourceFailed.value = false;
      try {
        const [data] = await Promise.all([api.get(`/api/admin/reservations/${sourceId}/`), loadContent()]);
        const r = data.reservation;
        const again = lastChoice({ last: { worker: r.worker, service: r.massage_name, duration: r.duration } }, contentState.content?.services || [], contentState.content?.therapists || []);
        form.worker = r.worker;
        if (again) pickService(again.service);
        else { serviceOpen.value = true; retired.value = r.massage_name; }
        pickClient(data.client);
        savedContact.value = data.client.saved;
        source.value = r;
        wantedTime.value = r.time_from;
        form.date = plan.value.usual; // the watcher loads its times and chooses the same one
      } catch (e) {
        sourceFailed.value = true;
      }
      sourceLoading.value = false;
    }

    function useSavedContact() {
      form.email = savedContact.value.email || form.email;
      form.phone = savedContact.value.phone || form.phone;
      savedContact.value = null;
    }
    watch(client, (now) => { if (!now) savedContact.value = null; });
    watch(() => form.time, (time) => { if (time) wantedTime.value = time; });

    async function repeatLast() {
      form.worker = lastTime.value.worker;
      pickService(lastTime.value.service);
      timesNext = true;
      await nextTick();
      showTimes();
    }

    /** Only the time is left to choose after repeating, so the page moves to it once the times are known. */
    let timesNext = false;
    function showTimes() {
      if (!timesNext || slotsLoading.value) return;
      timesNext = false;
      document.querySelector('.adm-times')?.scrollIntoView({ block: 'start' });
    }
    watch(slotsLoading, showTimes, { flush: 'post' });

    /* Day and time: only the starts where the whole service fits */
    const neededMinutes = computed(() => (form.massage_name ? Number(form.duration) : 30));
    const starts = computed(() => startsFor(slots.value, neededMinutes.value));
    const outsideFree = computed(() => slotsKnown.value && !slotsLoading.value && !!timeEnd.value && !starts.value.includes(form.time));

    const fetchSlots = async (date) => (await api.post('/check_available_slots/', { worker: form.worker, selectedDate: date })).available_slots || [];

    async function loadSlots() {
      slotsRequest += 1;
      const request = slotsRequest;
      if (!form.date || !form.worker) return;
      slotsLoading.value = true;
      slotsKnown.value = false;
      let found = [];
      let known = true;
      try { found = await fetchSlots(form.date); } catch (e) { known = false; }
      if (request !== slotsRequest) return;
      slots.value = found;
      slotsKnown.value = known;
      slotsLoading.value = false;
      if (source.value && !form.time && starts.value.includes(wantedTime.value)) form.time = wantedTime.value;
      nextDayWhenFull();
    }

    /** Nobody has chosen the day yet and today is full: show the nearest free one. */
    function nextDayWhenFull() {
      if (slotsKnown.value && !slotsLoading.value && !dateChosen && form.massage_name && !form.time && !starts.value.length) findDay();
    }

    async function findDay() {
      slotsRequest += 1;
      const request = slotsRequest;
      const from = form.date;
      dayNote.value = '';
      slotsLoading.value = true;
      let day = '';
      let failed = false;
      try {
        const events = (await api.get(`/check_available_slots_ahead/${form.worker}/`)).events || [];
        const days = events.filter((e) => mayFit(e.extendedProps?.available_count || 0, neededMinutes.value)).map((e) => String(e.start).slice(0, 10));
        for (const date of days.filter((d) => d > from).slice(0, 10)) {
          const found = await fetchSlots(date);
          if (request !== slotsRequest) return;
          if (startsFor(found, neededMinutes.value).length) { day = date; break; }
        }
      } catch (e) { failed = true; }
      if (request !== slotsRequest) return;
      slotsLoading.value = false;
      dateChosen = true;
      if (day) {
        form.date = day; // the watcher loads its times
        dayNote.value = `Najbližší voľný deň: ${weekday(day)} ${fmtDate(day)}`;
      } else {
        dayNote.value = failed ? 'Voľné dni sa nepodarilo načítať, skúste to znova.' : 'V najbližších dňoch sa táto služba nezmestí. Vyberte iný dátum.';
      }
    }

    function setDate(value) {
      dateChosen = true;
      dayNote.value = '';
      form.date = value;
    }

    function pickService(service) {
      form.serviceId = service.id;
      form.massage_name = service.backend_name;
      form.duration = service.duration;
      nextDayWhenFull();
    }

    async function submit() {
      error.value = '';
      if (!client.value) {
        clientError.value = 'Vyberte klienta alebo zadajte nového.';
        document.getElementById('adm-client')?.focus();
        return;
      }
      if (!form.name_surname.trim()) { error.value = 'Zadajte meno klienta.'; editContact(); return; }
      if (!form.massage_name) { error.value = 'Vyberte službu.'; return; }
      if (!form.time) { error.value = 'Vyberte čas začiatku.'; return; }
      saving.value = true;
      try {
        const data = await api.post('/create_reservation/', {
          selectedDate: form.date, timeSlot: form.time, duration: Number(form.duration), massageName: form.massage_name,
          nameSurname: form.name_surname.trim(), email: form.email.trim(), phone: form.phone.trim(), worker: form.worker, note: form.note.trim(),
        });
        emit('created');
        if (data.client_email === 'failed') {
          tellToCall('Rezervácia je vytvorená.', 'Potvrdenie sa klientovi nepodarilo odoslať. Pošlite ho znova tu v detaile alebo mu zavolajte.', form.phone.trim());
          emit('open', data.reservation_id);
          return;
        }
        const sent = data.client_email === 'sent';
        const from = window.history.state?.back || '/sprava';
        if (from.startsWith('/sprava')) toast(sent ? 'Rezervácia bola vytvorená a klientovi bolo odoslané potvrdenie.' : 'Rezervácia bola vytvorená.');
        else store.notify(t(sent ? 'admin.createdSent' : 'admin.createdDone')); // back to a page in the language of the website
        emit('close');
      } catch (err) {
        error.value = errorMessage(err, 'Rezerváciu sa nepodarilo vytvoriť.');
      } finally {
        saving.value = false;
      }
    }

    // With another therapist the time (e.g. clicked in the calendar) stays; when it is not free, the form tells it.
    watch(() => form.worker, loadSlots);
    watch(() => form.date, () => { form.time = ''; loadSlots(); });
    if (/^\d{2}:\d{2}$/.test(preset.time || '')) {
      setTimeout(() => { form.time = preset.time; }, 0);
    }
    watch(() => form.worker, () => {
      if (!services.value.find((s) => s.id === form.serviceId)) { form.serviceId = ''; form.massage_name = ''; }
    });

    onMounted(async () => {
      if (sourceId) { loadSource(); return; }
      await loadContent().catch(() => null);
      loadSlots();
    });
    loadClients();

    // The next appointment is filled in by itself, there only the note is worth asking about
    const dirty = computed(() => !!form.note.trim() || (!sourceId && !!(client.value || clientQuery.value.trim())));

    return {
      form, dirty, starts, slotsLoading, slotsKnown, dayNote, outsideFree, findDay, setDate, services, saving, error, timeEnd, pickService, submit,
      clients, clientsLoading, clientsFailed, clientError, loadClients, client, clientQuery, contactOpen, pickClient, newClient, editContact, clearClient,
      lastTimeText, repeated, repeatLast,
      sourceId, source, sourceFailed, sourceLoading, loadSource, savedContact, useSavedContact, serviceOpen, retired, wantedTime, plan, weekLabel, shortDate, weekday,
      minutesLabel, fmtDate, relativeDay, todayISO, durations: [30, 45, 60, 90, 120],
    };
  },
  template: `
    <a-modal :title="sourceId ? 'Ďalší termín' : 'Nová rezervácia'" wide :dirty="dirty" @close="$emit('close')">
      <load-failed v-if="sourceFailed" skin="panel" :busy="sourceLoading" @retry="loadSource" />
      <div v-else-if="sourceLoading" class="adm-loading"><i class="fa-solid fa-spinner fa-spin"></i></div>
      <template v-else>
      <client-picker
        id="adm-client" v-model:query="clientQuery" class="adm-client" lang="sk" :autofocus="!sourceId"
        :clients="clients" :loading="clientsLoading" :failed="clientsFailed" :client="client" :contact="form"
        :repeat="source ? '' : lastTimeText" :repeated="repeated" :error="clientError" editable :editing="contactOpen"
        @pick="pickClient" @create="newClient" @clear="clearClient" @edit="editContact" @repeat="repeatLast" @retry="loadClients"
      />
      <p v-if="savedContact && client" class="adm-alert is-info adm-saved-contact">
        <span>V klientoch je pod týmto menom uložený iný kontakt: <b>{{ [savedContact.phone, savedContact.email].filter(Boolean).join(', ') }}</b></span>
        <button type="button" class="adm-btn is-soft is-sm" @click="useSavedContact">Použiť uložený</button>
      </p>
      <div v-if="contactOpen" class="adm-grid-3">
        <a-field label="Meno a priezvisko" required><input id="adm-client-name" v-model="form.name_surname" type="text" maxlength="150" autocomplete="off" /></a-field>
        <a-field label="Telefón"><input v-model.trim="form.phone" type="tel" maxlength="20" autocomplete="off" /></a-field>
        <a-field label="E-mail" hint="Ak ho vyplníte, klientovi príde potvrdenie."><input v-model.trim="form.email" type="email" maxlength="254" autocomplete="off" /></a-field>
      </div>
      <template v-if="source">
        <p v-if="!serviceOpen" class="adm-next-what"><strong>{{ form.massage_name }} · {{ form.worker }}</strong>
          <button type="button" class="client-link" aria-label="Zmeniť službu alebo terapeuta" @click="serviceOpen = true">Zmeniť</button></p>
        <div class="adm-next" role="group" aria-labelledby="adm-next-title">
          <span id="adm-next-title" class="adm-label">Kedy</span>
          <div class="adm-next-weeks">
            <button v-for="w in plan.weeks" :key="w.weeks" type="button" :class="{ active: form.date === w.date }" :aria-pressed="form.date === w.date" @click="setDate(w.date)">
              <strong>{{ weekLabel(w.weeks) }}</strong><small>{{ shortDate(w.date, 'sk') }}</small>
            </button>
          </div>
          <small class="adm-hint">{{ plan.moved ? 'Návšteva bola ' + fmtDate(source.date) + ', týždne sa rátajú od ' + fmtDate(plan.from) + '.' : 'Rátané od návštevy ' + fmtDate(source.date) + ' o ' + source.time_from + '.' }}</small>
        </div>
      </template>
      <hr v-else class="adm-divider" />

      <div class="adm-grid-2">
        <a-field v-if="serviceOpen" label="Terapeut">
          <div class="adm-btn-group">
            <button v-for="w in ['Roman', 'Evka']" :key="w" type="button" :class="{ active: form.worker === w }" @click="form.worker = w">{{ w }}</button>
          </div>
        </a-field>
        <a-field label="Dátum" :hint="source ? '' : relativeDay(form.date)"><date-input :model-value="form.date" @update:model-value="setDate" :min="todayISO()" /></a-field>
      </div>

      <a-field v-if="serviceOpen" label="Služba" required :hint="retired && !form.massage_name ? '„' + retired + '“ už nie je v ponuke, vyberte inú službu.' : ''">
        <div class="adm-chip-row">
          <button v-for="s in services" :key="s.id" type="button" class="adm-chip" :class="{ active: form.serviceId === s.id }" @click="pickService(s)">
            {{ s.name.sk || s.backend_name }} · {{ s.price }}
          </button>
        </div>
      </a-field>

      <p v-if="source && !slotsLoading && slotsKnown && !outsideFree" class="adm-alert adm-next-state" :class="form.time ? 'is-success' : 'is-warning'" role="status">
        <i class="fa-solid" :class="form.time ? 'fa-circle-check' : 'fa-triangle-exclamation'"></i>
        <span v-if="form.time"><b>{{ weekday(form.date) }} {{ fmtDate(form.date) }} o {{ form.time }}</b> je voľné.</span>
        <span v-else><b>{{ weekday(form.date) }} {{ fmtDate(form.date) }} o {{ wantedTime }}</b> nie je voľné. {{ starts.length ? 'Vyberte iný čas alebo týždeň.' : 'Vyberte iný týždeň.' }}</span>
      </p>

      <a-field label="Začiatok" class="adm-times" required :hint="form.time && timeEnd ? 'Koniec o ' + timeEnd + ' (' + minutesLabel(form.duration) + ')' : 'Vyberte voľný čas alebo zadajte vlastný.'">
        <div v-if="slotsLoading" class="adm-muted adm-small"><i class="fa-solid fa-spinner fa-spin"></i> Hľadám voľné časy…</div>
        <template v-else>
          <span v-if="dayNote" class="adm-muted adm-small" role="status">{{ dayNote }}</span>
          <div class="adm-chip-row" style="margin-bottom:.5rem">
            <button v-for="slot in starts" :key="slot" type="button" class="adm-chip" :class="{ active: form.time === slot }" @click="form.time = slot">{{ slot }}</button>
            <template v-if="!starts.length">
              <span class="adm-muted adm-small">{{ slotsKnown ? 'V tento deň podľa rozvrhu nie je voľný čas – môžete zadať vlastný čas nižšie.' : 'Voľné časy sa nepodarilo načítať – môžete zadať vlastný čas nižšie.' }}</span>
              <button type="button" class="adm-btn is-soft is-sm" @click.prevent="findDay">Nájsť najbližší voľný deň</button>
            </template>
          </div>
        </template>
        <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
          <time-input v-model="form.time" />
          <a-select v-model="form.duration" :options="durations.map(d => ({ value: d, label: minutesLabel(d) }))" aria-label="Dĺžka" />
        </div>
        <span v-if="outsideFree" class="adm-warn adm-small" role="status">{{ form.time }} – {{ timeEnd }} nie je podľa rozvrhu voľné. Rezervácia sa vytvorí, len ak sa neprekrýva s inou.</span>
      </a-field>

      <a-field label="Interná poznámka"><textarea v-model="form.note" rows="2" maxlength="200"></textarea></a-field>
      <p v-if="error" class="adm-alert is-error" role="alert"><i class="fa-solid fa-circle-exclamation"></i> {{ error }}</p>
      </template>

      <template #footer>
        <button class="adm-btn is-soft" @click="$emit('close')">Zrušiť</button>
        <button class="adm-btn is-primary" :disabled="saving || sourceLoading || sourceFailed" @click="submit">
          <i class="fa-solid" :class="saving ? 'fa-spinner fa-spin' : 'fa-check'"></i> Vytvoriť rezerváciu
        </button>
      </template>
    </a-modal>
  `,
});

/* -------------------------------------------------------------------- list */
export const ReservationsView = defineComponent({
  name: 'ReservationsView',
  components: { ...adminComponents, ReservationDetail, NewReservation, LoadFailed },
  setup() {
    const route = VueRouter.useRoute();
    const router = VueRouter.useRouter();
    const loading = ref(true);
    const failed = ref(false);
    const rows = ref([]);
    const meta = reactive({ page: 1, pages: 1, total: 0, per_page: 25 });
    const filters = reactive({
      q: '', worker: '', status: route.query.status || '', when: route.query.status === 'pending' ? 'upcoming' : 'upcoming',
      date_from: '', date_to: '', order: 'asc',
    });
    let timer = null;

    const detailId = computed(() => (route.params.id && route.params.id !== 'nova' ? route.params.id : null));
    const creating = computed(() => route.path.endsWith('/nova'));
    const workerColors = computed(() => Object.fromEntries((store.content?.therapists || []).map((t) => [t.key, t.color])));

    const groups = computed(() => {
      const result = [];
      let current = null;
      for (const r of rows.value) {
        if (!current || current.date !== r.date) {
          current = { date: r.date, items: [] };
          result.push(current);
        }
        current.items.push(r);
      }
      return result;
    });

    function query(page = meta.page) {
      const params = new URLSearchParams({ page: String(page), per_page: String(meta.per_page) });
      Object.entries(filters).forEach(([k, v]) => { if (v) params.set(k, v); });
      return params;
    }

    let lastLoad = 0;
    async function load(page = 1) {
      loading.value = true;
      lastLoad += 1;
      const thisLoad = lastLoad;
      try {
        const data = await api.get(`/api/admin/reservations/?${query(page)}`);
        if (thisLoad !== lastLoad) return; // a newer filter is on its way
        rows.value = data.reservations;
        Object.assign(meta, { page: data.page, pages: data.pages, total: data.total, per_page: data.per_page });
        ui.pendingCount = data.pending_count;
        failed.value = false;
      } catch (error) {
        if (thisLoad !== lastLoad) return;
        failed.value = true; // the old rows would belong to another filter
        store.checkAccess(error);
      } finally {
        if (thisLoad === lastLoad) loading.value = false;
      }
    }

    function setWhen(value) {
      filters.when = value;
      filters.order = value === 'upcoming' ? 'asc' : 'desc';
    }

    function quickRange(kind) {
      const today = todayISO();
      filters.when = 'all';
      filters.order = 'asc';
      if (kind === 'today') { filters.date_from = today; filters.date_to = today; }
      if (kind === 'tomorrow') { const t = addDaysISO(today, 1); filters.date_from = t; filters.date_to = t; }
      if (kind === 'week') {
        const [y, m, d] = today.split('-').map(Number);
        const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
        filters.date_from = addDaysISO(today, -dow);
        filters.date_to = addDaysISO(today, 6 - dow);
      }
    }

    function clearFilters() {
      Object.assign(filters, { q: '', worker: '', status: '', when: 'upcoming', date_from: '', date_to: '', order: 'asc' });
    }

    const hasFilters = computed(() => !!(filters.q || filters.worker || filters.status || filters.date_from || filters.date_to || filters.when !== 'upcoming'));

    function exportCsv() {
      window.location.href = `/api/admin/reservations/export/?${query(1)}`;
    }

    function openDetail(r) { router.push(`/sprava/rezervacie/${r.id}`); }
    /** Back where the reservation was opened: the dashboard, a calendar or /all_reservations/. */
    function closeModal() {
      const from = window.history.state?.back;
      if (from && (creating.value || !from.startsWith('/sprava/rezervacie'))) router.back();
      else router.push({ path: '/sprava/rezervacie', query: creating.value ? {} : route.query });
    }
    const openCreated = (id) => router.replace(`/sprava/rezervacie/${id}`);

    async function approve(r) {
      try {
        const response = await confirmDialog({
          title: 'Schváliť rezerváciu?', confirm: 'Schváliť', lines: [{ text: r.name_surname, strong: true }, `${relativeDay(r.date)}, ${r.time_from}–${r.time_to}`],
          run: () => api.post('/approve_reservation/', { id: r.id }),
        });
        if (!response) return;
        toastApproved(response, r.phone_number);
      } catch (error) { toastRefused(error); }
      load(meta.page);
    }

    watch(filters, () => {
      clearTimeout(timer);
      timer = setTimeout(() => load(1), 250);
    }, { deep: true });

    onMounted(() => load(1));

    const statusOptions = [
      { value: '', label: 'Všetky stavy' },
      { value: 'pending', label: 'Čakajúce na schválenie', color: '#d97706' },
      { value: 'approved', label: 'Schválené', color: '#0f7e7a' },
      { value: 'active', label: 'Nezrušené' },
      { value: 'cancelled', label: 'Zrušené', color: '#9ca3af' },
    ];

    return {
      statusOptions,
      loading, failed, rows, meta, filters, groups, detailId, creating, workerColors, hasFilters,
      load, setWhen, quickRange, clearFilters, exportCsv, openDetail, closeModal, openCreated, route, approve,
      fmtDate, relativeDay, weekday, plural, formatPrice, STATUS_META, todayISO,
    };
  },
  template: `
    <div>
      <a-page-head title="Rezervácie" :subtitle="failed || (loading && !rows.length) ? '' : meta.total + ' ' + plural(meta.total, 'rezervácia', 'rezervácie', 'rezervácií') + (hasFilters ? ' podľa filtra' : ' – nadchádzajúce')">
        <button class="adm-btn is-soft" @click="exportCsv" title="Stiahnuť ako tabuľku pre Excel"><i class="fa-solid fa-file-csv"></i><span class="hide-sm"> Export</span></button>
        <router-link class="adm-btn is-primary" to="/sprava/rezervacie/nova"><i class="fa-solid fa-plus"></i> Nová rezervácia</router-link>
      </a-page-head>

      <div class="adm-card" style="padding:1rem 1rem .2rem">
        <div class="adm-toolbar">
          <div class="adm-search"><i class="fa-solid fa-magnifying-glass"></i><input v-model.trim="filters.q" type="search" placeholder="Hľadať meno, telefón, e-mail, poznámku…" /></div>
          <div class="adm-btn-group">
            <button :class="{ active: filters.when === 'upcoming' }" @click="setWhen('upcoming')">Nadchádzajúce</button>
            <button :class="{ active: filters.when === 'past' }" @click="setWhen('past')">Minulé</button>
            <button :class="{ active: filters.when === 'all' }" @click="setWhen('all')">Všetky</button>
          </div>
        </div>
        <div class="adm-toolbar">
          <a-select v-model="filters.status" :options="statusOptions" aria-label="Stav" />
          <a-select v-model="filters.worker" :options="[{ value: '', label: 'Obaja terapeuti' }, ...['Roman', 'Evka'].map(w => ({ value: w, label: w, color: workerColors[w] }))]" aria-label="Terapeut" />
          <date-input v-model="filters.date_from" placeholder="Od dátumu" />
          <date-input v-model="filters.date_to" placeholder="Do dátumu" />
          <button class="adm-btn is-ghost is-sm" @click="quickRange('today')">Dnes</button>
          <button class="adm-btn is-ghost is-sm" @click="quickRange('tomorrow')">Zajtra</button>
          <button class="adm-btn is-ghost is-sm" @click="quickRange('week')">Tento týždeň</button>
          <button v-if="hasFilters" class="adm-btn is-ghost is-sm is-danger" @click="clearFilters"><i class="fa-solid fa-xmark"></i> Zrušiť filtre</button>
        </div>
      </div>

      <load-failed v-if="failed" skin="panel" :busy="loading" @retry="load(meta.page)" />
      <div v-else-if="loading && !rows.length" class="adm-loading"><i class="fa-solid fa-spinner fa-spin"></i> Načítavam…</div>
      <div v-else-if="!rows.length" class="adm-card"><a-empty icon="fa-calendar-xmark" text="Žiadne rezervácie nezodpovedajú filtru." /></div>
      <template v-else>
        <div v-for="g in groups" :key="g.date" class="adm-card" :style="{ opacity: loading ? .6 : 1 }">
          <div class="adm-card-head" style="padding-bottom:.2rem">
            <h2 style="text-transform:capitalize">{{ relativeDay(g.date) === 'Dnes' || relativeDay(g.date) === 'Zajtra' || relativeDay(g.date) === 'Včera' ? relativeDay(g.date) + ' · ' + weekday(g.date) + ' ' + fmtDate(g.date) : weekday(g.date) + ' ' + fmtDate(g.date) }}</h2>
            <span class="adm-badge">{{ g.items.length }}</span>
          </div>
          <div class="adm-card-body adm-res-list">
            <table class="adm-table adm-res-table">
              <tbody>
                <tr v-for="r in g.items" :key="r.id" class="is-clickable" :class="{ 'is-cancelled': r.status_key === 'cancelled', 'is-waiting': r.status_key === 'pending' && !r.is_past }" @click="openDetail(r)">
                  <td class="adm-res-time"><span class="adm-strong">{{ r.time_from }}</span> <span class="adm-muted">– {{ r.time_to }}</span></td>
                  <td class="adm-res-client">
                    <span class="adm-strong">{{ r.name_surname }}</span>
                    <span class="adm-sub">{{ [r.phone_number, r.email].filter(Boolean).join(' · ') || 'bez kontaktu' }}</span>
                  </td>
                  <td class="adm-res-worker"><span class="adm-dot" :style="{ background: workerColors[r.worker] }"></span> {{ r.worker }}</td>
                  <td class="adm-res-service">{{ r.massage_name || '–' }}</td>
                  <td class="adm-res-status">
                    <span class="adm-badge" :class="STATUS_META[r.status_key].cls">{{ STATUS_META[r.status_key].label }}</span>
                    <span v-if="r.no_show" class="adm-badge is-missed">Neprišiel</span>
                    <span v-if="r.special_request || r.personal_note" class="adm-sub" :title="[r.special_request, r.personal_note].filter(Boolean).join(' | ')"><i class="fa-regular fa-comment"></i> poznámka</span>
                  </td>
                  <td class="adm-td-actions" @click.stop>
                    <button v-if="r.status_key === 'pending' && !r.is_past" class="adm-btn is-success is-sm" @click="approve(r)"><i class="fa-solid fa-check"></i> Schváliť</button>
                    <button class="adm-icon-btn" title="Detail" :aria-label="'Detail: ' + r.name_surname" @click="openDetail(r)"><i class="fa-solid fa-chevron-right"></i></button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="adm-pagination">
          <span>Strana {{ meta.page }} z {{ meta.pages }} · {{ meta.total }} spolu</span>
          <div style="display:flex;gap:.5rem;align-items:center">
            <a-select v-model="meta.per_page" size="sm" :options="[25, 50, 100].map(n => ({ value: n, label: n + ' na stranu' }))" @change="load(1)" />
            <button class="adm-btn is-soft is-sm" :disabled="meta.page <= 1" @click="load(meta.page - 1)"><i class="fa-solid fa-chevron-left"></i></button>
            <button class="adm-btn is-soft is-sm" :disabled="meta.page >= meta.pages" @click="load(meta.page + 1)"><i class="fa-solid fa-chevron-right"></i></button>
          </div>
        </div>
      </template>

      <reservation-detail v-if="detailId" :key="detailId" :id="detailId" @close="closeModal" @changed="load(meta.page)" />
      <new-reservation v-if="creating" :key="route.fullPath" @close="closeModal" @created="load(1)" @open="openCreated" />
    </div>
  `,
});

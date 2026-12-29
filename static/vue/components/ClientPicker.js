const { defineComponent, ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;
const { useI18n } = VueI18n;

import { storedMassage } from '../store.js';
import { indexClients, markEmail, markPhone, markText, searchClients, similarClients } from '../utils/clients.js';
import { plainDate } from '../utils/dates.js';

const RECENT_SHOWN = 8;
const FOUND_SHOWN = 30;

/** Under the fields of a new client: saved ones who may be the same person, so that nobody is there twice. */
export const SimilarClients = defineComponent({
  name: 'SimilarClients',
  props: { clients: { type: Array, default: () => [] }, client: { type: Object, default: null }, contact: { type: Object, required: true }, lang: { type: String, required: true } },
  emits: ['pick'],
  setup(props, { emit }) {
    const i18n = useI18n();
    const index = computed(() => indexClients(props.clients));
    async function pick(client) {
      emit('pick', client);
      await nextTick();
      document.querySelector('.client-card .client-change')?.focus();
    }
    return {
      pick,
      title: computed(() => i18n.t('client.similar', {}, { locale: props.lang })),
      similar: computed(() => (props.client && !props.client.id ? similarClients(index.value, props.contact) : [])),
    };
  },
  template: `
    <div class="client-similar" role="status">
      <template v-if="similar.length">
        <strong>{{ title }}</strong>
        <button v-for="one in similar" :key="one.id" type="button" @click="pick(one)">
          <span>{{ one.name_surname }}</span>
          <small v-if="one.phone || one.email">{{ [one.phone, one.email].filter(Boolean).join(' · ') }}</small>
        </button>
      </template>
    </div>
  `,
});

/** Admin only: finds a saved client by name, phone or e-mail, or starts a new one. Used in /reservation/ and /sprava/.
 *  `client` is the chosen option from /api/reservation-bootstrap/, { id: '' } for a new one, null while searching.
 *  `contact` is the form with the values that will be really saved. */
export const ClientPicker = defineComponent({
  name: 'ClientPicker',
  props: {
    id: { type: String, required: true },
    clients: { type: Array, default: () => [] },
    loading: Boolean,
    failed: Boolean,
    client: { type: Object, default: null },
    contact: { type: Object, required: true },
    query: { type: String, default: '' },
    repeat: { type: String, default: '' }, // text of the last choice, empty = nothing to repeat
    repeated: Boolean,
    editable: Boolean, // the contact can be changed on this screen
    editing: Boolean, // and its fields are just shown under the card
    hint: { type: String, default: '' },
    errors: { type: Array, default: () => [] }, // keys of texts
    autofocus: Boolean,
    lang: { type: String, required: true },
  },
  emits: ['update:query', 'pick', 'create', 'clear', 'edit', 'repeat', 'retry'],
  setup(props, { emit }) {
    const i18n = useI18n();
    const t = (key) => i18n.t(key, {}, { locale: props.lang });
    const error = computed(() => props.errors.map(t).join(' '));
    const root = ref(null);
    const input = ref(null);
    const list = ref(null);
    const open = ref(false);
    const active = ref(-1);
    const maxHeight = ref(360);
    let quiet = false;

    const searching = computed(() => !!props.query.trim());
    const index = computed(() => indexClients(props.clients));
    const found = computed(() => searchClients(index.value, props.query));
    const shown = computed(() => found.value.slice(0, searching.value ? FOUND_SHOWN : RECENT_SHOWN));
    const visitText = (visit) => [storedMassage(visit.service, props.lang), visit.worker].filter(Boolean).join(' · ');
    const lastText = (visit) => `${t('client.last')} ${plainDate(visit.date, props.lang)} · ${visitText(visit)}`;
    const nextText = (visit) => `${t('client.next')} ${plainDate(visit.date, props.lang)} ${visit.time} · ${visitText(visit)}`;
    const rows = computed(() => (open.value ? shown.value.map((client) => ({
      client,
      name: markText(client.name_surname, props.query),
      phone: markPhone(client.phone, props.query),
      email: markEmail(client, props.query),
      visit: client.last ? lastText(client.last) : (client.next ? nextText(client.next) : ''),
    })) : []));
    // The last option starts a new client. Before the list has come Enter does not choose it, it would make a duplicate.
    const newIndex = computed(() => rows.value.length);
    const count = computed(() => rows.value.length + 1);
    const status = computed(() => {
      if (!open.value) return '';
      if (props.loading) return t('client.loading');
      if (!searching.value) return '';
      return found.value.length ? t('client.found').replace('[n]', found.value.length) : t('client.none');
    });
    const optionId = (position) => `${props.id}-option-${position}`;

    /** On a phone the field moves to the top, so the results fit above the keyboard. */
    function place() {
      if (!open.value || !input.value) return;
      const screen = window.visualViewport || { height: window.innerHeight, offsetTop: 0 };
      const room = () => screen.offsetTop + screen.height - input.value.getBoundingClientRect().bottom - 14;
      if (room() < 330) input.value.scrollIntoView({ block: 'start', behavior: 'instant' });
      maxHeight.value = Math.max(150, Math.min(440, Math.round(room())));
    }

    async function show() {
      if (open.value) return;
      open.value = true;
      active.value = searching.value && !props.loading ? 0 : -1;
      await nextTick();
      place();
    }
    function hide() {
      open.value = false;
      active.value = -1;
    }

    function onFocus() {
      if (!quiet) show();
      quiet = false;
    }
    function onFocusOut(event) {
      if (!root.value?.contains(event.relatedTarget)) hide();
    }
    function onInput(event) {
      emit('update:query', event.target.value);
      show();
    }
    // Enter takes the best match while typing
    watch(() => [props.query, props.loading], () => {
      active.value = searching.value && !props.loading ? 0 : -1;
      if (list.value) list.value.scrollTop = 0;
    }, { flush: 'post' });

    async function move(step) {
      if (!open.value) await show();
      else if (count.value) active.value = active.value < 0 ? (step > 0 ? 0 : count.value - 1) : (active.value + step + count.value) % count.value;
      if (active.value < 0 && count.value) active.value = step > 0 ? 0 : count.value - 1;
      await nextTick();
      document.getElementById(optionId(active.value))?.scrollIntoView({ block: 'nearest' });
    }

    function choose(position) {
      if (position < 0 || position >= count.value) return;
      if (position === newIndex.value) emit('create', props.query);
      else emit('pick', rows.value[position].client);
      hide();
    }

    function onKeydown(event) {
      if (event.isComposing) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        move(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (open.value) choose(active.value);
        else show();
      } else if (event.key === 'Escape' && (open.value || props.query)) {
        event.preventDefault();
        event.stopPropagation();
        if (open.value) hide();
        else emit('update:query', '');
      }
    }

    // The field and the card replace each other, the focus must not fall to the start of the page.
    watch(() => props.client, async (now, before) => {
      if (!!now === !!before) return;
      const focusHere = !document.activeElement || document.activeElement === document.body || root.value?.contains(document.activeElement);
      await nextTick();
      if (!focusHere) return;
      (now ? root.value?.querySelector('.client-repeat') || root.value?.querySelector('.client-change') : input.value)?.focus();
      if (now) root.value?.scrollIntoView({ block: 'nearest' }); // the name was above the edge of a small screen
    });

    onMounted(() => {
      window.visualViewport?.addEventListener('resize', place);
      // Only with a mouse: on a phone the keyboard would cover the form
      if (props.autofocus && !props.client && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
        quiet = true;
        input.value?.focus({ preventScroll: true });
      }
    });
    onBeforeUnmount(() => window.visualViewport?.removeEventListener('resize', place));

    return {
      t, error, root, input, list, open, active, maxHeight, searching, found, shown, rows, newIndex, status, optionId, lastText, nextText,
      show, onFocus, onFocusOut, onInput, onKeydown, choose,
    };
  },
  template: `
    <div ref="root" class="client-picker" @focusout="onFocusOut">
      <div v-if="client" class="client-card">
        <div class="client-card-name">
          <small v-if="!client.id" class="client-tag">{{ t('client.new') }}</small>
          <strong v-if="client.id || !editing">{{ contact.name_surname || '–' }}</strong>
        </div>
        <button type="button" class="client-link client-change" :aria-label="client.id ? t('client.changeLabel') : null" @click="$emit('clear')">{{ t(client.id ? 'reservation.change' : 'client.back') }}</button>
        <div class="client-card-text">
          <span v-if="contact.phone && !editing">{{ contact.phone }}</span>
          <span v-if="contact.email && !editing">{{ contact.email }}</span>
          <small v-if="client.last">{{ lastText(client.last) }}</small>
          <small v-if="client.next">{{ nextText(client.next) }}</small>
          <small v-if="editable && !editing && !contact.email">{{ t('client.noEmail') }}</small>
        </div>
        <button v-if="editable && !editing" type="button" class="client-link client-edit" @click="$emit('edit')">{{ t('client.edit') }}</button>
        <button v-if="repeat" type="button" class="client-repeat" :class="{ 'is-done': repeated }" :aria-pressed="repeated" @click="$emit('repeat')">
          <i class="fa-solid" :class="repeated ? 'fa-check' : 'fa-rotate-left'" aria-hidden="true"></i>
          <span><strong>{{ t('client.repeat') }}</strong> <small>{{ repeat }}</small></span>
        </button>
      </div>

      <p v-if="client && error" class="client-check" role="alert" tabindex="-1">{{ error }}</p>

      <template v-if="!client">
        <label class="client-label" :for="id">{{ t('client.label') }}</label>
        <small v-if="hint" :id="id + '-hint'" class="client-hint">{{ hint }}</small>
        <small v-if="error" :id="id + '-error'" class="field-error">{{ error }}</small>
        <div class="client-find">
        <div class="client-search">
          <i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i>
          <input
            :id="id" ref="input" type="text" :value="query" :placeholder="t('client.placeholder')" maxlength="150"
            autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" enterkeyhint="search"
            role="combobox" aria-autocomplete="list" aria-haspopup="listbox" :aria-expanded="open" :aria-controls="id + '-list'"
            :aria-activedescendant="open && active >= 0 ? optionId(active) : undefined"
            :aria-invalid="!!error" :aria-describedby="error ? id + '-error' : (hint ? id + '-hint' : undefined)"
            @focus="onFocus" @click="show" @input="onInput" @keydown="onKeydown"
          />
          <div v-show="open" ref="list" class="client-list" tabindex="-1" :style="{ maxHeight: maxHeight + 'px' }" @mousedown.prevent>
            <p v-if="loading" class="client-note"><span class="calendar-spinner"></span> {{ t('client.loading') }}</p>
            <p v-else-if="failed" class="client-note">{{ t('client.failed') }}
              <button type="button" class="client-link" @click="$emit('retry')">{{ t('reservation.retry') }}</button>
            </p>
            <p v-else-if="searching && !rows.length" class="client-note">{{ t('client.none') }}</p>
            <p v-else-if="!searching && rows.length" class="client-note client-note-title">{{ t('client.recent') }}</p>
            <ul :id="id + '-list'" role="listbox" :aria-label="t('client.label')">
              <li v-for="(row, position) in rows" :id="optionId(position)" :key="row.client.id" role="option" :aria-selected="active === position"
                class="client-option" :class="{ active: active === position }" @click="choose(position)">
                <strong><template v-for="part in row.name"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></strong>
                <span v-if="row.client.phone || row.client.email" class="client-contact">
                  <span v-if="row.client.phone"><template v-for="part in row.phone"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
                  <span v-if="row.client.email"><template v-for="part in row.email"><mark v-if="part.hit">{{ part.text }}</mark><template v-else>{{ part.text }}</template></template></span>
                </span>
                <small v-if="row.visit">{{ row.visit }}</small>
              </li>
              <li :id="optionId(newIndex)" key="new" role="option" :aria-selected="active === newIndex"
                class="client-option client-option-new" :class="{ active: active === newIndex }" @click="choose(newIndex)">
                <i class="fa-solid fa-plus" aria-hidden="true"></i>
                <strong>{{ t('client.new') }}<template v-if="searching">: {{ query.trim() }}</template></strong>
              </li>
            </ul>
            <p v-if="searching && found.length > rows.length" class="client-note">{{ t('client.more').replace('[shown]', rows.length).replace('[n]', found.length) }}</p>
          </div>
        </div>
        <button type="button" class="client-new" @click="$emit('create', query)"><i class="fa-solid fa-plus" aria-hidden="true"></i> {{ t('client.new') }}</button>
        </div>
        <span class="visually-hidden" role="status">{{ status }}</span>
      </template>
    </div>
  `,
});

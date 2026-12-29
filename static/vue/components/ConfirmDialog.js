const { computed, defineComponent, nextTick, ref, useId, watch } = Vue;
const { useI18n } = VueI18n;

import { useDialog } from '../utils/dialog.js';

const DOUBLE_TAP = 350;

/** Small window with a question (or a short form), the slot has the text and fields. A question asked from a function: ask() in utils/ask.js.
 *  `tone` 'danger' is for cancelling and deleting, 'main' for the rest; `skin` 'panel' looks like /sprava/ and is always Slovak.
 *  Nothing closes it while `busy`. A field with data-autofocus gets the focus (with `focusButton` the safe button), on touch screens the heading
 *  (it would only pull up the keyboard). `fallback` gets the focus when the opener is gone after closing.
 *  Without `cancelLabel` there is one button that closes. Slot `actions` replaces the buttons. */
export const ConfirmDialog = defineComponent({
  name: 'ConfirmDialog',
  props: {
    open: Boolean, title: String, confirmLabel: String, cancelLabel: String, busy: Boolean, error: String, fallback: String, disabled: Boolean, focusButton: Boolean,
    tone: { type: String, default: 'danger' }, skin: { type: String, default: 'web' },
  },
  emits: ['confirm', 'close'],
  setup(props, { emit }) {
    const i18n = useI18n();
    const t = (key) => (props.skin === 'panel' ? i18n.t(key, {}, { locale: 'sk' }) : i18n.t(key));
    const id = useId();
    const card = ref(null);
    const css = computed(() => (props.skin === 'panel'
      ? { cancel: 'adm-btn is-soft', confirm: props.tone === 'main' ? 'adm-btn is-primary' : 'adm-btn is-danger-soft' }
      : { cancel: 'btn btn-secondary-soft', confirm: props.tone === 'main' ? 'btn btn-primary-strong' : 'btn btn-danger-soft' }));

    // The second tap of a double tap on the opener lands in the window that has just appeared
    let shownAt = 0;
    const isTooSoon = () => performance.now() - shownAt < DOUBLE_TAP;

    function close() {
      if (!props.busy) emit('close');
    }
    const closeAround = () => { if (!isTooSoon()) close(); };
    function confirm() {
      if (props.busy || props.disabled || isTooSoon()) return;
      emit(props.cancelLabel ? 'confirm' : 'close');
    }

    function focusInside() {
      const buttons = card.value?.querySelectorAll('.modal-actions button') || [];
      const wanted = props.focusButton ? buttons[props.tone === 'main' ? buttons.length - 1 : 0] : card.value?.querySelector('[data-autofocus]');
      ((window.matchMedia('(pointer: fine)').matches && wanted) || card.value?.querySelector('h2'))?.focus();
    }

    useDialog({ isOpen: () => props.open, card, close, focusInside, fallback: props.fallback });
    watch(() => props.open, (open) => { if (open) shownAt = performance.now(); }, { immediate: true });
    // The pressed button was switched off while it was sending
    watch(() => props.busy, async (busy) => {
      await nextTick();
      if (!busy && props.open && !card.value?.contains(document.activeElement)) focusInside();
    });

    return { t, id, card, css, close, closeAround, confirm };
  },
  template: `
    <div v-if="open" class="modal-shell auth-shell" @mousedown.self="closeAround">
      <div ref="card" class="modal-card auth-card confirm-card" :class="{ 'is-panel': skin === 'panel' }" role="dialog" aria-modal="true" :aria-labelledby="id" tabindex="-1">
        <h2 :id="id" tabindex="-1">{{ title }}</h2>
        <button type="button" class="modal-close" :disabled="busy" @click="close" :aria-label="t('common.close')">
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>
        <form novalidate :aria-busy="busy" @submit.prevent="confirm">
          <slot></slot>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          <div class="modal-actions">
            <slot name="actions" :css="css">
              <button v-if="cancelLabel" type="button" :class="css.cancel" :disabled="busy" @click="close">{{ cancelLabel }}</button>
              <button type="submit" :class="cancelLabel ? css.confirm : css.cancel" :disabled="busy || disabled"><i v-if="busy" class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i>{{ busy ? t('common.loading') : confirmLabel || t('common.close') }}</button>
            </slot>
          </div>
        </form>
      </div>
    </div>
  `,
});

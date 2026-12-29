const { computed, defineComponent, ref } = Vue;
const { useI18n } = VueI18n;

import { useDialog } from '../utils/dialog.js';

/** Small window with a question (or a short form), the slot has the text and fields.
 *  `tone` 'danger' is for cancelling and deleting, 'main' for the rest; `skin` 'panel' looks like /sprava/.
 *  Nothing closes it while `busy`. A field with data-autofocus gets the focus, on touch screens the heading
 *  (it would only pull up the keyboard). `fallback` gets the focus when the opener is gone after closing. */
export const ConfirmDialog = defineComponent({
  name: 'ConfirmDialog',
  props: {
    open: Boolean, title: String, confirmLabel: String, cancelLabel: String, busy: Boolean, busyLabel: String, closeLabel: String, error: String, fallback: String,
    tone: { type: String, default: 'danger' }, skin: { type: String, default: 'web' },
  },
  emits: ['confirm', 'close'],
  setup(props, { emit }) {
    const { t } = useI18n();
    const card = ref(null);
    const css = computed(() => (props.skin === 'panel'
      ? { cancel: 'adm-btn is-soft', confirm: props.tone === 'main' ? 'adm-btn is-primary' : 'adm-btn is-danger-solid' }
      : { cancel: 'btn btn-secondary-soft', confirm: props.tone === 'main' ? 'btn btn-primary-strong' : 'btn btn-danger-soft' }));

    function close() {
      if (!props.busy) emit('close');
    }

    function focusInside() {
      const field = window.matchMedia('(pointer: fine)').matches && card.value?.querySelector('[data-autofocus]');
      (field || card.value?.querySelector('h2'))?.focus();
    }

    useDialog({ isOpen: () => props.open, card, close, focusInside, fallback: props.fallback });

    return { t, card, css, close };
  },
  template: `
    <div v-if="open" class="modal-shell auth-shell" @mousedown.self="close">
      <div ref="card" class="modal-card auth-card confirm-card" :class="{ 'is-panel': skin === 'panel' }" role="dialog" aria-modal="true" aria-labelledby="confirm-title" tabindex="-1">
        <h2 id="confirm-title" tabindex="-1">{{ title }}</h2>
        <button type="button" class="modal-close" @click="close" :aria-label="closeLabel || t('common.close')">
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>
        <form novalidate @submit.prevent="busy || $emit('confirm')">
          <slot></slot>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          <div class="modal-actions">
            <button type="button" :class="css.cancel" :disabled="busy" @click="close">{{ cancelLabel }}</button>
            <button type="submit" :class="css.confirm" :disabled="busy">{{ busy ? busyLabel || t('common.loading') : confirmLabel }}</button>
          </div>
        </form>
      </div>
    </div>
  `,
});

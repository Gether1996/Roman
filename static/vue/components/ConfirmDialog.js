const { defineComponent, ref } = Vue;
const { useI18n } = VueI18n;

import { useDialog } from '../utils/dialog.js';

/** Small window that asks before something is cancelled or deleted; the slot has the text and fields.
 *  Nothing closes it while `busy`. A field with data-autofocus gets the focus, on touch screens the heading
 *  (it would only pull up the keyboard). `fallback` gets the focus when the opener is gone after closing. */
export const ConfirmDialog = defineComponent({
  name: 'ConfirmDialog',
  props: { open: Boolean, title: String, confirmLabel: String, cancelLabel: String, busy: Boolean, error: String, fallback: String },
  emits: ['confirm', 'close'],
  setup(props, { emit }) {
    const { t } = useI18n();
    const card = ref(null);

    function close() {
      if (!props.busy) emit('close');
    }

    function focusInside() {
      const field = window.matchMedia('(pointer: fine)').matches && card.value?.querySelector('[data-autofocus]');
      (field || card.value?.querySelector('h2'))?.focus();
    }

    useDialog({ isOpen: () => props.open, card, close, focusInside, fallback: props.fallback });

    return { t, card, close };
  },
  template: `
    <div v-if="open" class="modal-shell auth-shell" @mousedown.self="close">
      <div ref="card" class="modal-card auth-card confirm-card" role="dialog" aria-modal="true" aria-labelledby="confirm-title" tabindex="-1">
        <h2 id="confirm-title" tabindex="-1">{{ title }}</h2>
        <button type="button" class="modal-close" @click="close" :aria-label="t('common.close')">
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>
        <form novalidate @submit.prevent="busy || $emit('confirm')">
          <slot></slot>
          <p v-if="error" class="form-error" role="alert">{{ error }}</p>
          <div class="modal-actions">
            <button type="button" class="btn btn-secondary-soft" :disabled="busy" @click="close">{{ cancelLabel }}</button>
            <button type="submit" class="btn btn-danger-soft" :disabled="busy">{{ busy ? t('common.loading') : confirmLabel }}</button>
          </div>
        </form>
      </div>
    </div>
  `,
});

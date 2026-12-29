const { defineComponent, ref, computed, nextTick, onMounted, onBeforeUnmount } = Vue;
const { useI18n } = VueI18n;

/** Labelled input with a hint and an error under it, the slot follows them. Other attributes (autocomplete, maxlength…) go to the input.
 *  A password can be shown; sending the form hides it again (also so that password managers recognise it). */
export const FormField = defineComponent({
  name: 'FormField',
  inheritAttrs: false,
  props: { id: String, label: String, modelValue: String, type: { type: String, default: 'text' }, hint: String, error: String },
  emits: ['update:modelValue'],
  setup(props) {
    const { t } = useI18n();
    const input = ref(null);
    const shown = ref(false);
    const describedBy = computed(() => (props.error || props.hint ? `${props.id}-note` : null));
    let form = null;

    /** The cursor stays where it was, browsers move it when the type changes. */
    async function setShown(value) {
      if (shown.value === value) return;
      const { selectionStart, selectionEnd } = input.value;
      const active = document.activeElement === input.value;
      shown.value = value;
      await nextTick();
      if (active) input.value?.setSelectionRange(selectionStart, selectionEnd);
    }
    const hide = () => setShown(false);

    if (props.type === 'password') {
      onMounted(() => {
        form = input.value.form;
        form?.addEventListener('submit', hide);
      });
      onBeforeUnmount(() => form?.removeEventListener('submit', hide));
    }

    return { t, input, shown, describedBy, setShown };
  },
  template: `
    <div class="field">
      <label :for="id">{{ label }}</label>
      <div v-if="type === 'password'" class="password-box">
        <input v-bind="$attrs" ref="input" :id="id" :type="shown ? 'text' : 'password'" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)"
          autocapitalize="none" autocorrect="off" spellcheck="false" aria-required="true" :aria-invalid="!!error" :aria-describedby="describedBy" />
        <button type="button" class="password-show" :aria-pressed="shown" :aria-label="t('auth.showPasswordLabel')" :aria-controls="id"
          @mousedown.prevent @click="setShown(!shown)">
          <i class="fa-solid" :class="shown ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>{{ t('auth.showPassword') }}
        </button>
      </div>
      <input v-else v-bind="$attrs" ref="input" :id="id" :type="type" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)"
        aria-required="true" :aria-invalid="!!error" :aria-describedby="describedBy" />
      <small v-if="error" :id="id + '-note'" class="field-error">{{ error }}</small>
      <small v-else-if="hint" :id="id + '-note'" class="field-hint">{{ hint }}</small>
      <slot></slot>
    </div>
  `,
});

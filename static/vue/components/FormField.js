const { defineComponent, computed } = Vue;

/** Labelled input with a hint and an error under it. Other attributes (autocomplete, maxlength…) go to the input. */
export const FormField = defineComponent({
  name: 'FormField',
  inheritAttrs: false,
  props: { id: String, label: String, modelValue: String, type: { type: String, default: 'text' }, hint: String, error: String },
  emits: ['update:modelValue'],
  setup(props) {
    const describedBy = computed(() => (props.error || props.hint ? `${props.id}-note` : null));
    return { describedBy };
  },
  template: `
    <div class="field">
      <label :for="id">{{ label }}</label>
      <input v-bind="$attrs" :id="id" :type="type" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)"
        aria-required="true" :aria-invalid="!!error" :aria-describedby="describedBy" />
      <small v-if="error" :id="id + '-note'" class="field-error">{{ error }}</small>
      <small v-else-if="hint" :id="id + '-note'" class="field-hint">{{ hint }}</small>
    </div>
  `,
});

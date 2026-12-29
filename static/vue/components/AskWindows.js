const { defineComponent } = Vue;

import { asked, closeAsked, confirmAsked } from '../utils/ask.js';
import { ConfirmDialog } from './ConfirmDialog.js';

/** Windows opened by ask() and tell(), once in the page (main.js). */
export const AskWindows = defineComponent({
  name: 'AskWindows',
  components: { ConfirmDialog },
  setup: () => ({ asked, closeAsked, confirmAsked }),
  template: `
    <confirm-dialog v-for="win in asked" :key="win.id" open :title="win.title" :confirm-label="win.confirm" :cancel-label="win.cancel" :tone="win.tone" :skin="win.skin"
      :busy="win.busy" :error="win.error" :disabled="!!win.options && win.value === null" :fallback="win.fallback" :focus-button="!win.field && !win.options"
      @confirm="confirmAsked(win)" @close="closeAsked(win)">
      <div v-if="win.lines.length" class="ask-lines">
        <p v-for="(line, index) in win.lines" :key="index">
          <a v-if="line.href" class="booking-link" :href="line.href">{{ line.text }}</a>
          <strong v-else-if="line.strong">{{ line.text }}</strong>
          <template v-else>{{ line.text }}</template>
        </p>
      </div>
      <div v-if="win.field" class="field">
        <label v-if="win.field.label" :for="'ask-field-' + win.id">{{ win.field.label }}</label>
        <component :is="win.field.multiline ? 'textarea' : 'input'" :id="'ask-field-' + win.id" :value="win.value" :rows="win.field.multiline ? 3 : null" :type="win.field.multiline ? null : 'text'"
          :maxlength="win.field.maxLength || null" :readonly="win.busy" :aria-label="win.field.label ? null : win.title" :aria-invalid="!!win.fieldError" :aria-describedby="win.fieldError ? 'ask-error-' + win.id : null" data-autofocus @input="win.value = $event.target.value; win.fieldError = ''"></component>
        <small v-if="win.fieldError" :id="'ask-error-' + win.id" class="field-error" role="alert">{{ win.fieldError }}</small>
      </div>
      <div v-if="win.options" class="ask-options" role="radiogroup" :aria-label="win.title">
        <label v-for="option in win.options" :key="option.value">
          <input v-model="win.value" type="radio" :name="'ask-' + win.id" :value="option.value" :disabled="win.busy" />
          <span><b>{{ option.label }}</b><small v-if="option.hint">{{ option.hint }}</small></span>
        </label>
      </div>
    </confirm-dialog>
  `,
});

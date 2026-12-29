const { defineComponent } = Vue;
const { useI18n } = VueI18n;

/** Instead of data that did not come: says so and offers another try. Never show an empty list then, it would be a lie.
 *  It stays while `busy`, so the button does not disappear under the finger. `skin` 'panel' is for /sprava/, always in Slovak. */
export const LoadFailed = defineComponent({
  name: 'LoadFailed',
  props: { busy: Boolean, skin: { type: String, default: 'web' } },
  emits: ['retry'],
  setup(props) {
    const i18n = useI18n();
    return { t: (key) => (props.skin === 'panel' ? i18n.t(key, {}, { locale: 'sk' }) : i18n.t(key)) };
  },
  template: `
    <div class="stage-error load-failed" :class="{ 'is-panel': skin === 'panel' }" role="alert">
      <p>{{ t('reservation.loadFailed') }}</p>
      <button type="button" :class="skin === 'panel' ? 'adm-btn is-primary' : 'btn btn-primary-strong'" :disabled="busy" @click="$emit('retry')">{{ t(busy ? 'common.loading' : 'reservation.retry') }}</button>
    </div>
  `,
});

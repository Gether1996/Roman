const { defineComponent, ref, reactive, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { store } from '../store.js';
import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { focusFirstError, newPasswordErrors } from '../utils/authForm.js';
import { FormField } from '../components/FormField.js';

// Opened from the "forgotten password" e-mail: /nove-heslo/#<account>.<token>
// The part after # never leaves the browser in an address; it is only posted.
export const NewPasswordView = defineComponent({
  name: 'NewPasswordView',
  components: { FormField },
  setup() {
    const { t } = useI18n();
    const route = VueRouter.useRoute();
    const router = VueRouter.useRouter();

    const root = ref(null);
    const state = ref('checking'); // checking, offline, invalid, form, done
    const email = ref('');
    const form = reactive({ password: '', confirm: '' });
    const errors = ref({});
    const formError = ref(null);
    const saving = ref(false);
    let link = null;

    function send(url, data) {
      return fetchJSON(url, { method: 'POST', body: JSON.stringify(data) });
    }

    async function show(next) {
      state.value = next;
      await nextTick();
      root.value?.querySelector('h1')?.focus();
    }

    async function checkLink() {
      const asked = link;
      state.value = 'checking';
      let next = 'form';
      try {
        email.value = (await send('/api/password-reset/check/', asked)).email;
      } catch (error) {
        next = error.data?.error_code === 'INVALID_LINK' ? 'invalid' : 'offline';
      }
      if (asked === link) show(next);
    }

    // Also when another link is opened in the same tab.
    watch(() => route.hash, (hash) => {
      if (route.path !== '/nove-heslo/' || (!hash && state.value === 'done')) return;
      const [uid = '', token = ''] = hash.slice(1).split('.');
      link = { uid, token };
      form.password = '';
      form.confirm = '';
      if (uid && token) checkLink();
      else show('invalid');
    }, { immediate: true });

    watch(form, () => { errors.value = {}; }, { flush: 'sync' });

    async function submit() {
      if (saving.value) return;
      formError.value = null;
      errors.value = newPasswordErrors(form.password, form.confirm, t);
      if (Object.keys(errors.value).length) {
        await nextTick();
        focusFirstError(root.value);
        return;
      }
      saving.value = true;
      try {
        await send('/api/password-reset/confirm/', { ...link, password: form.password });
        form.password = '';
        form.confirm = '';
        show('done');
        router.replace({ path: route.path }); // the used link does not stay in the address
        store.bootstrap().catch(() => null); // the old session of this account has just ended
      } catch (error) {
        if (error.data?.error_code === 'INVALID_LINK') show('invalid');
        else formError.value = error.data || {};
      } finally {
        saving.value = false;
      }
    }

    return {
      store, root, state, email, form, errors, formError, saving, checkLink, submit, localizedBackendMessage, t,
    };
  },
  template: `
    <section ref="root" class="page-section container-shell">
      <div class="glass-panel new-password" :aria-busy="state === 'checking'">
        <p v-if="state === 'checking'" class="stage-loading" role="status">{{ t('common.loading') }}</p>

        <template v-else-if="state === 'offline'">
          <h1 tabindex="-1">{{ t('auth.resetTitle') }}</h1>
          <p>{{ t('auth.failed') }}</p>
          <button type="button" class="btn btn-primary-strong" @click="checkLink()">{{ t('reservation.retry') }}</button>
        </template>

        <template v-else-if="state === 'invalid'">
          <h1 tabindex="-1">{{ t('auth.linkInvalidTitle') }}</h1>
          <p>{{ t('auth.linkInvalidText') }}</p>
          <button type="button" class="btn btn-primary-strong" @click="store.openAuth('forgot')">{{ t('auth.requestNewLink') }}</button>
        </template>

        <template v-else-if="state === 'done'">
          <h1 tabindex="-1">{{ t('auth.resetDoneTitle') }}</h1>
          <template v-if="store.isAuthenticated">
            <p>{{ t('auth.successLogin') }}</p>
            <router-link class="btn btn-primary-strong" to="/reservation/">{{ t('nav.reserve') }}</router-link>
          </template>
          <template v-else>
            <p>{{ t('auth.resetDoneText') }}</p>
            <button type="button" class="btn btn-primary-strong" @click="store.openAuth('login', email)">{{ t('nav.login') }}</button>
          </template>
        </template>

        <form v-else novalidate @submit.prevent="submit">
          <h1 tabindex="-1">{{ t('auth.resetTitle') }}</h1>
          <p>{{ email }}</p>
          <input type="text" name="username" autocomplete="username" :value="email" readonly hidden />
          <form-field id="new-password" v-model="form.password" type="password" :label="t('auth.resetTitle')" :hint="t('auth.passwordHint')" :error="errors.password"
            name="new-password" autocomplete="new-password" />
          <form-field id="new-password-confirm" v-model="form.confirm" type="password" :label="t('auth.confirmPassword')" :error="errors.confirm"
            name="confirm-password" autocomplete="new-password" />
          <p v-if="formError" class="form-error" role="alert">{{ localizedBackendMessage(formError, store.language, t('auth.failed')) }}</p>
          <button type="submit" class="btn btn-primary-strong" :disabled="saving">{{ saving ? t('common.loading') : t('auth.submitReset') }}</button>
        </form>
      </div>
    </section>
  `,
});

const { defineComponent, ref, reactive, computed, watch, nextTick } = Vue;
const { useI18n } = VueI18n;

import { store } from '../store.js';
import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { focusFirstError, isEmail, newPasswordErrors } from '../utils/authForm.js';
import { useDialog } from '../utils/dialog.js';
import { FormField } from './FormField.js';

const emptyForm = () => ({
  name: '', surname: '', email: '', phone_number: '', password: '', confirm: '', consent: false,
});

// Sign in, registration and "forgotten password" (which only asks for the e-mail with a link).
export const AuthModal = defineComponent({
  name: 'AuthModal',
  components: { FormField },
  setup() {
    const { t } = useI18n();

    const card = ref(null);
    const form = reactive(emptyForm());
    const errors = ref({});
    const formError = ref('');
    const loading = ref(false);
    const linkSentTo = ref('');

    const mode = computed(() => store.authModalMode);
    const title = computed(() => {
      if (mode.value === 'register') return t('auth.registerTitle');
      if (mode.value === 'login') return t('auth.loginTitle');
      return linkSentTo.value ? t('auth.forgotSentTitle') : t('auth.forgotTitle');
    });
    const submitLabel = computed(() => ({
      login: t('auth.submitLogin'), register: t('auth.submitRegister'), forgot: t('auth.submitForgot'),
    }[mode.value]));

    function closeModal() {
      store.closeAuth();
    }

    /** With a mouse straight to the first field; on touch screens that would only pull up the keyboard. */
    function focusInside() {
      const field = window.matchMedia('(pointer: fine)').matches && card.value?.querySelector('input');
      (field || card.value?.querySelector('h2'))?.focus();
    }

    useDialog({
      isOpen: () => !!store.authModalMode,
      card,
      close: closeModal,
      focusInside,
      fallback: '.nav-account-trigger, .menu-button',
    });

    // The e-mail stays when switching between the forms, passwords and errors do not.
    watch(mode, async (current, previous) => {
      errors.value = {};
      formError.value = '';
      linkSentTo.value = '';
      form.password = '';
      form.confirm = '';
      if (!current) {
        Object.assign(form, emptyForm());
      } else if (!previous) {
        form.email = store.authEmail;
      } else {
        await nextTick();
        focusInside();
      }
    });

    function clearError(name) {
      if (errors.value[name]) errors.value = { ...errors.value, [name]: '' };
    }
    Object.keys(form).forEach((name) => watch(() => form[name], () => clearError(name), { flush: 'sync' }));

    function validate() {
      const found = {};
      if (mode.value === 'register') {
        if (!form.name.trim()) found.name = t('auth.missingField');
        if (!form.surname.trim()) found.surname = t('auth.missingField');
        if (!form.phone_number.trim()) found.phone_number = t('reservation.errorNoPhone');
        Object.assign(found, newPasswordErrors(form.password, form.confirm, t));
        if (!form.consent) found.consent = t('auth.missingConsent');
      }
      if (mode.value === 'login' && !form.password) found.password = t('auth.missingPassword');
      if (!form.email.trim()) found.email = t('reservation.errorNoEmail');
      else if (!isEmail(form.email.trim())) found.email = t('reservation.errorInvalidEmail');
      return found;
    }

    function send(url, data) {
      return fetchJSON(url, { method: 'POST', body: JSON.stringify(data) });
    }

    async function submit() {
      if (loading.value) return;
      formError.value = '';
      errors.value = validate();
      if (Object.keys(errors.value).length) {
        await nextTick();
        focusFirstError(card.value);
        return;
      }

      const submitted = mode.value;
      const email = form.email.trim();
      loading.value = true;
      try {
        if (submitted === 'forgot') {
          await send('/api/password-reset/', { email });
          if (mode.value !== 'forgot') return; // closed or switched meanwhile
          linkSentTo.value = email;
          await nextTick();
          card.value?.querySelector('h2')?.focus();
          return;
        }
        if (submitted === 'login') {
          await send('/login_api/', { email, password: form.password });
        } else {
          await send('/registration/', {
            name: form.name.trim(),
            surname: form.surname.trim(),
            email,
            phone_number: form.phone_number.trim(),
            password: form.password,
            consent: form.consent,
          });
        }
        await store.bootstrap();
        closeModal();
        store.notify(t(submitted === 'login' ? 'auth.successLogin' : 'auth.successRegister'));
      } catch (error) {
        formError.value = localizedBackendMessage(error.data, store.language, t('auth.failed'));
      } finally {
        loading.value = false;
      }
    }

    return {
      store, card, form, errors, formError, loading, linkSentTo, mode, title, submitLabel, closeModal, submit, t,
    };
  },
  template: `
    <div v-if="mode" class="modal-shell auth-shell" @mousedown.self="closeModal">
      <div ref="card" class="modal-card auth-card" role="dialog" aria-modal="true" aria-labelledby="auth-title" tabindex="-1">
        <h2 id="auth-title" tabindex="-1">{{ title }}</h2>
        <button type="button" class="modal-close" @click="closeModal" :aria-label="t('common.close')">
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>

        <div v-if="linkSentTo" class="auth-sent">
          <p><strong>{{ linkSentTo }}</strong></p>
          <p>{{ t('auth.forgotSentText') }}</p>
          <p class="auth-muted">{{ t('auth.forgotSentSpam') }}</p>
          <button type="button" class="btn btn-secondary-soft" @click="store.authModalMode = 'login'">{{ t('auth.backToLogin') }}</button>
        </div>

        <form v-else class="auth-form" novalidate @submit.prevent="submit">
          <p v-if="mode === 'forgot'" class="auth-intro">{{ t('auth.forgotText') }}</p>

          <div v-if="mode === 'register'" class="auth-pair">
            <form-field id="auth-name" v-model="form.name" :label="t('auth.name')" :error="errors.name" name="given-name" autocomplete="given-name" maxlength="30" />
            <form-field id="auth-surname" v-model="form.surname" :label="t('auth.surname')" :error="errors.surname" name="family-name" autocomplete="family-name" maxlength="30" />
          </div>

          <form-field id="auth-email" v-model="form.email" type="email" :label="t('auth.email')" :error="errors.email" name="email"
            :autocomplete="mode === 'login' ? 'username' : 'email'" />

          <form-field v-if="mode === 'register'" id="auth-phone" v-model="form.phone_number" type="tel" :label="t('auth.phone')" :error="errors.phone_number"
            name="tel" autocomplete="tel" maxlength="30" />

          <form-field v-if="mode !== 'forgot'" :key="mode" id="auth-password" v-model="form.password" type="password" :label="t('auth.password')" :error="errors.password"
            :hint="mode === 'register' ? t('auth.passwordHint') : ''" name="password" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" />

          <button v-if="mode === 'login'" type="button" class="link-button auth-forgot" @click="store.authModalMode = 'forgot'">{{ t('auth.forgotLink') }}</button>

          <template v-if="mode === 'register'">
            <form-field id="auth-confirm" v-model="form.confirm" type="password" :label="t('auth.confirmPassword')" :error="errors.confirm"
              name="confirm-password" autocomplete="new-password" />

            <label class="consent-check">
              <input type="checkbox" v-model="form.consent" aria-required="true" :aria-invalid="!!errors.consent" :aria-describedby="errors.consent ? 'auth-consent-error' : null" />
              <span v-if="store.language === 'en'">I agree to the <router-link to="/obchodne-podmienky/" target="_blank">terms</router-link> and acknowledge the <router-link to="/ochrana-osobnych-udajov/" target="_blank">privacy policy</router-link>.</span>
              <span v-else>Súhlasím s <router-link to="/obchodne-podmienky/" target="_blank">obchodnými podmienkami</router-link> a beriem na vedomie <router-link to="/ochrana-osobnych-udajov/" target="_blank">spracovanie osobných údajov</router-link>.</span>
            </label>
            <p v-if="errors.consent" id="auth-consent-error" class="field-error consent-error">{{ errors.consent }}</p>
          </template>

          <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>

          <div class="modal-actions">
            <button type="button" class="btn btn-secondary-soft" @click="closeModal">{{ t('common.cancel') }}</button>
            <button type="submit" class="btn btn-primary-strong" :disabled="loading">{{ loading ? t('common.loading') : submitLabel }}</button>
          </div>

          <p v-if="mode === 'login'" class="auth-switch">
            {{ t('auth.switchToRegister') }}
            <button type="button" class="link-button" @click="store.authModalMode = 'register'">{{ t('auth.registerTitle') }}</button>
          </p>
          <p v-else-if="mode === 'register'" class="auth-switch">
            {{ t('auth.switchToLogin') }}
            <button type="button" class="link-button" @click="store.authModalMode = 'login'">{{ t('auth.loginTitle') }}</button>
          </p>
          <p v-else class="auth-switch">
            <button type="button" class="link-button" @click="store.authModalMode = 'login'">{{ t('auth.backToLogin') }}</button>
          </p>
        </form>
      </div>
    </div>
  `,
});

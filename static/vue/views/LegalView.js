const { defineComponent, computed } = Vue;
const { useI18n } = VueI18n;

import { tr, section } from '../store.js';
import { plainDate } from '../utils/dates.js';
import { RichText } from '../components/RichText.js';

export const LegalView = defineComponent({
  name: 'LegalView',
  components: { RichText },
  props: { page: { type: String, required: true } },
  setup(props) {
    const { t, locale } = useI18n();
    const doc = computed(() => section('legal')[props.page] || {});
    const contact = computed(() => section('contact'));
    const general = computed(() => section('general'));
    return { t, locale, tr, doc, contact, general, plainDate };
  },
  template: `
    <section class="page-section container-shell legal-page">
      <div class="glass-panel legal-card">
        <span class="section-kicker">{{ general.site_name || 'Masáže Vlčince' }}</span>
        <h1>{{ tr(doc.title) }}</h1>
        <p v-if="doc.updated" class="legal-updated">{{ t('legal.effective') }}: {{ plainDate(doc.updated, locale) }}</p>

        <div class="legal-operator">
          <strong>{{ t('legal.operator') }}</strong>
          <span>{{ contact.company_name || general.site_name || 'Masáže Vlčince' }}</span>
          <span v-if="contact.company_address">{{ contact.company_address }}</span>
          <span v-else-if="contact.address">{{ contact.address }}{{ contact.city ? ', ' + contact.city : '' }}</span>
          <span v-if="contact.company_ico">{{ t('legal.ico') }}: {{ contact.company_ico }}<template v-if="contact.company_dic"> · {{ t('legal.dic') }}: {{ contact.company_dic }}</template></span>
          <span v-if="contact.company_register">{{ contact.company_register }}</span>
          <span v-if="contact.email">{{ t('reservation.email') }}: <a :href="'mailto:' + contact.email">{{ contact.email }}</a></span>
          <span v-if="contact.phones && contact.phones.length">{{ t('reservation.phone') }}: {{ contact.phones.map(p => p.number).join(', ') }}</span>
        </div>

        <rich-text :text="tr(doc.body)" />

        <div class="legal-links">
          <router-link v-if="page !== 'terms'" to="/obchodne-podmienky/">{{ t('legal.terms') }}</router-link>
          <router-link v-if="page !== 'privacy'" to="/ochrana-osobnych-udajov/">{{ t('legal.privacy') }}</router-link>
          <router-link v-if="page !== 'cookies'" to="/cookies/">{{ t('titles.cookies') }}</router-link>
        </div>
      </div>
    </section>
  `,
});

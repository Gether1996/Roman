const { defineComponent, computed } = Vue;
const { useI18n } = VueI18n;

import { tr, section, phonesOf } from '../store.js';
import { phoneHref } from '../utils/formatters.js';

export const SiteFooter = defineComponent({
  name: 'SiteFooter',
  setup() {
    const { t } = useI18n();
    const general = computed(() => section('general'));
    const contact = computed(() => section('contact'));
    const year = new Date().getFullYear();
    const company = computed(() => {
      const c = contact.value;
      return [c.company_name, c.company_address, c.company_ico ? `${t('legal.ico')}: ${c.company_ico}` : '', c.company_dic ? `${t('legal.dic')}: ${c.company_dic}` : '']
        .filter(Boolean).join(' · ');
    });
    return { t, tr, general, contact, company, year, phonesOf, phoneHref };
  },
  template: `
    <footer class="app-footer">
      <div class="container-shell footer-inner">
        <div class="footer-col">
          <span class="footer-brand">{{ tr(general.footer_text) || general.site_name || 'Masáže Vlčince' }}</span>
          <span class="footer-copy">© {{ year }}</span>
          <span v-if="company" class="footer-company">{{ company }}</span>
          <span v-if="contact.company_register" class="footer-company">{{ contact.company_register }}</span>
        </div>
        <address v-if="contact.address || phonesOf().length" class="footer-col">
          <a v-if="contact.address && contact.maps_url" :href="contact.maps_url" target="_blank" rel="noopener">{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></a>
          <span v-else-if="contact.address">{{ contact.address }}<template v-if="contact.city">, {{ contact.city }}</template></span>
          <a v-for="phone in phonesOf()" :key="phone.number" :href="phoneHref(phone.number)">{{ phone.label ? phone.label + ': ' : '' }}{{ phone.number }}</a>
        </address>
        <nav class="footer-links">
          <router-link to="/obchodne-podmienky/">{{ t('legal.terms') }}</router-link>
          <router-link to="/ochrana-osobnych-udajov/">{{ t('legal.privacy') }}</router-link>
          <router-link to="/cookies/">{{ t('titles.cookies') }}</router-link>
        </nav>
      </div>
    </footer>
  `,
});

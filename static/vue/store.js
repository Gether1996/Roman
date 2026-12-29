const { reactive } = Vue;

import { fetchJSON } from './utils/api.js';
import { dropForeignChoice } from './utils/bookingChoice.js';
import { formatServiceName, normalizeText } from './utils/formatters.js';

let noticeTimer = null;

export const store = reactive({
  isBootstrapped: false,
  isAuthenticated: false,
  isSuperuser: false,
  language: document.documentElement.lang === 'en' ? 'en' : 'sk', // the page itself already comes in the chosen one
  user: {
    email: '',
    name: '',
    surname: '',
    phone_number: '',
  },
  // Editable website content (texts, prices, therapists...) from the admin panel.
  content: null,
  bookingRules: { lead_days: 2 },
  homeMedia: { gallery: true, vouchers: true },
  authModalMode: null, // login, register, forgot
  authEmail: '',
  notice: '',
  noticeFailed: false,
  get role() {
    if (this.isSuperuser) return 'admin';
    return this.isAuthenticated ? 'client' : 'guest';
  },
  async bootstrap({ signal } = {}) {
    const data = await fetchJSON('/api/bootstrap/', { signal });
    this.isAuthenticated = data.is_authenticated;
    this.isSuperuser = data.is_superuser;
    // The language lives in the session. When that has ended meanwhile (expired, a changed password), the page keeps the one it is in.
    if (!this.isBootstrapped) this.language = data.language || 'sk';
    else if (data.language !== this.language) fetchJSON(`/switch_language/${this.language}/`, { method: 'POST' }).catch(() => null);
    this.user = data.user || this.user;
    dropForeignChoice(this.role);
    if (data.content) this.content = data.content;
    if (data.booking_rules) this.bookingRules = data.booking_rules;
    if (data.home_media) this.homeMedia = data.home_media;
    this.isBootstrapped = true;
    return data;
  },
  /** After refused data: the sign-in may have ended meanwhile, the page then asks for it again. */
  async checkAccess(error) {
    if ([401, 403].includes(error.status)) await this.bootstrap().catch(() => null);
  },
  openAuth(mode, email = '') {
    this.authEmail = email;
    this.authModalMode = mode;
  },
  closeAuth() {
    this.authModalMode = null;
  },
  /** Short confirmation that disappears by itself. It waits for a closing window and the
   *  returning focus, a screen reader could miss a change made at the same moment. */
  notify(message, failed = false) {
    clearTimeout(noticeTimer);
    this.notice = '';
    noticeTimer = setTimeout(() => {
      this.notice = message;
      this.noticeFailed = failed;
      noticeTimer = setTimeout(() => { this.notice = ''; }, 5000);
    }, 300);
  },
});

/** Pick the right language from a bilingual {sk, en} value (falls back to SK). */
export function tr(value, lang = store.language) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  return (lang === 'en' ? value.en : value.sk) || value.sk || value.en || '';
}

/** Name of a massage stored in a reservation (always the Slovak `backend_name`) as the price list has it in this language. */
export function massageName(stored, lang = store.language) {
  const service = section('services', []).find((one) => one.backend_name === stored);
  return (service && tr(service.name, lang)) || formatServiceName(stored, lang);
}

/** The same for the admin: in Slovak exactly what is stored. */
export const storedMassage = (stored, lang = store.language) => (lang === 'en' ? massageName(stored, lang) : stored || '');

/** Stored names to look for when somebody types what an English page shows ("massage" -> "masáž"). */
export function searchedMassages(text, lang = store.language) {
  if (lang !== 'en' || !text) return text ? [text] : [];
  const typed = normalizeText(text);
  const listed = section('services', []).filter((one) => normalizeText(tr(one.name, 'en')).includes(typed)).map((one) => one.backend_name);
  return [...new Set([text, text.replace(/massage/gi, 'masáž').replace(/system/gi, 'systém'), ...listed])];
}

/** Shortcut to a content section with a safe fallback. */
export function section(name, fallback = {}) {
  return (store.content && store.content[name]) || fallback;
}

/** Is this homepage section really shown? Links to hidden or empty sections would lead nowhere. */
export function hasHomeSection(id) {
  const visible = (name) => section('sections')[name]?.visible !== false;
  const listed = (name) => section(name, []).some((item) => item.visible !== false);
  if (id === 'services') return visible('therapists') && listed('therapists');
  if (id === 'techniques') return visible('techniques') && listed('techniques');
  if (id === 'pricing') {
    return visible('pricing') && (section('services', []).some((s) => s.active !== false)
      || section('passes', []).some((p) => p.enabled !== false && p.show_on_home !== false));
  }
  if (id === 'gallery' || id === 'vouchers') return visible(id) && store.homeMedia[id];
  return visible(id);
}

/** The therapist accepts online bookings (the admin can always create one). */
export const canBook = (therapist) => therapist.booking_enabled !== false || store.isSuperuser;

/** Phones of the salon; with a therapist's key only that person's, when there are any. */
export function phonesOf(key = '') {
  const phones = (section('contact').phones || []).filter((phone) => phone.number);
  const own = phones.filter((phone) => normalizeText(phone.label).includes(normalizeText(key)));
  return own.length ? own : phones;
}

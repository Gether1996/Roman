// Shared helpers for the superadmin panel (/sprava/). The whole panel is Slovak only.
const { reactive } = Vue;

import { fetchJSON, getCookie } from '../utils/api.js';
import { ask, tell } from '../utils/ask.js';
import { addDaysISO, pluralForm, todayISO, weekdayIndex } from '../utils/dates.js';
import { phoneHref } from '../utils/formatters.js';

export * from '../utils/dates.js';

/** 'YYYY-MM-DD…' → 'DD. MM. YYYY' */
export function fmtDate(value) {
  if (!value) return '–';
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return String(value);
  return `${match[3]}. ${match[2]}. ${match[1]}`;
}

/** 'YYYY-MM-DDTHH:MM…' → 'DD. MM. YYYY HH:MM' */
export function fmtDateTime(value) {
  if (!value) return '–';
  const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!match) return fmtDate(value);
  return `${match[3]}. ${match[2]}. ${match[1]} ${match[4]}:${match[5]}`;
}

export const WEEKDAYS = ['nedeľa', 'pondelok', 'utorok', 'streda', 'štvrtok', 'piatok', 'sobota'];
export const WEEKDAYS_SHORT = ['ne', 'po', 'ut', 'st', 'št', 'pi', 'so'];
export const MONTHS = ['január', 'február', 'marec', 'apríl', 'máj', 'jún', 'júl', 'august', 'september', 'október', 'november', 'december'];
export const MONTHS_GEN = ['januára', 'februára', 'marca', 'apríla', 'mája', 'júna', 'júla', 'augusta', 'septembra', 'októbra', 'novembra', 'decembra'];

export function weekday(iso, short = false) {
  return (short ? WEEKDAYS_SHORT : WEEKDAYS)[weekdayIndex(iso)];
}

/** Human label: Dnes / Zajtra / Včera / 'pondelok 10. 11. 2026' */
export function relativeDay(iso) {
  const today = todayISO();
  const day = String(iso).slice(0, 10);
  if (day === today) return 'Dnes';
  if (day === addDaysISO(today, 1)) return 'Zajtra';
  if (day === addDaysISO(today, -1)) return 'Včera';
  return `${weekday(day)} ${fmtDate(day)}`;
}

/** 'MM-DD' → '15. novembra' */
export function fmtMonthDay(mmdd) {
  const match = String(mmdd || '').match(/^(\d{2})-(\d{2})$/);
  if (!match) return '–';
  return `${Number(match[2])}. ${MONTHS_GEN[Number(match[1]) - 1]}`;
}

export function isMonthDayActive(from, to, today = todayISO()) {
  const md = today.slice(5);
  if (!from || !to) return false;
  return from <= to ? (md >= from && md <= to) : (md >= from || md <= to);
}

/** Slovak plural: plural(3, 'rezervácia', 'rezervácie', 'rezervácií') */
export function plural(n, one, few, many) {
  return { one, few, many }[pluralForm(Math.abs(n))];
}

export function formatPrice(value) {
  return Number(value || 0).toLocaleString('sk-SK', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' €';
}

export function minutesLabel(min) {
  const n = Number(min) || 0;
  if (n < 60) return `${n} min`;
  const h = Math.floor(n / 60);
  const rest = n % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

// ------------------------------------------------------------------------ API
export function errorMessage(error, fallback = 'Niečo sa nepodarilo. Skúste to prosím znova.') {
  const data = error?.data;
  if (data && typeof data === 'object') {
    return data.message_sk || fallback;
  }
  if (error?.status === 403) return 'Nemáte oprávnenie. Prihláste sa prosím znova.';
  return fallback;
}

export const api = {
  get: (url) => fetchJSON(url),
  post: (url, body = {}) => fetchJSON(url, { method: 'POST', body: JSON.stringify(body) }),
  del: (url, body) => fetchJSON(url, { method: 'DELETE', ...(body ? { body: JSON.stringify(body) } : {}) }),
  async upload(url, files, field = 'file') {
    const form = new FormData();
    (Array.isArray(files) ? files : [files]).forEach((file) => form.append(field, file));
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-CSRFToken': getCookie('csrftoken'), Accept: 'application/json' },
      body: form,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error('Upload failed');
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  },
};

// --------------------------------------------------------------- toasts/dialogs
export const ui = reactive({
  toasts: [],
  windows: 0, // open AModal windows, messages are then shown inside them
  showEnglish: (() => {
    try { return localStorage.getItem('adm_show_en') !== '0'; } catch (e) { return true; }
  })(),
  pendingCount: 0,
  sidebarOpen: false,
});

export function setShowEnglish(value) {
  ui.showEnglish = value;
  try { localStorage.setItem('adm_show_en', value ? '1' : '0'); } catch (e) { /* ignore */ }
}

let toastId = 0;
export function toast(message, type = 'success', timeout = 3200) {
  const id = ++toastId;
  ui.toasts.push({ id, message, type });
  setTimeout(() => {
    const index = ui.toasts.findIndex((t) => t.id === id);
    if (index >= 0) ui.toasts.splice(index, 1);
  }, timeout);
}

export function toastError(error, fallback) {
  toast(errorMessage(error, fallback), 'error', 6000);
}

/** The client does not know: somebody has to call, so it stays until it is closed. */
export const tellToCall = (title, text, phone) => tell({ skin: 'panel', title, lines: [text, phone && { text: phone, href: phoneHref(phone) }] });

/** After an approval: did the confirmation really reach the client? */
export function toastApproved(response, phone) {
  if (response.client_email === 'sent') {
    toast('Rezervácia bola schválená, klientovi odišlo potvrdenie.');
  } else if (response.client_email === 'failed') {
    tellToCall('Rezervácia je schválená.', `E-mail sa klientovi nepodarilo odoslať. ${phone ? 'Zavolajte mu alebo ho v detaile rezervácie' : 'V detaile rezervácie ho'} pošlite znova.`, phone);
  } else if (response.client_email === 'past') {
    toast('Rezervácia je označená ako schválená. Termín už prebehol, klientovi nič neodišlo.');
  } else if (phone) {
    tellToCall('Rezervácia je schválená.', 'Klient nemá e-mail, zavolajte mu.', phone);
  } else {
    toast('Rezervácia bola schválená. Klient nemá e-mail.', 'success', 8000);
  }
}

/** The same after a cancellation or a change of the time; `client_email` is empty when nobody asked for an e-mail. */
export function toastEmailed(done, response, phone) {
  const call = phone ? 'Zavolajte mu.' : 'Dajte mu vedieť inak.';
  if (response.client_email === 'sent') {
    toast(`${done} Klientovi odišiel e-mail.`);
  } else if (response.client_email === 'failed') {
    tellToCall(done, `E-mail sa klientovi nepodarilo odoslať. ${call}`, phone);
  } else if (response.client_email === 'none') {
    tellToCall(done, `Klient nemá e-mail. ${call}`, phone);
  } else if (response.client_email === 'past') {
    toast(`${done} Termín už prebehol, klientovi nič neodišlo.`);
  } else {
    toast(done);
  }
}

/** Refused approval: that somebody has approved it meanwhile is not a mistake. */
export function toastRefused(error) {
  if (error.data?.error_code === 'ALREADY_APPROVED') toast(errorMessage(error), 'info', 6000);
  else toastError(error);
}

/** Asks -> true, or null / false when it was closed. With `run` it is sent from the open window: after a failure the window stays and says why,
 *  -> the answer of the server. What was refused for good (e.g. somebody was faster) is thrown. */
export async function confirmDialog({ title, text = '', lines = [text], confirm = 'Potvrdiť', danger = false, run = null }) {
  const result = await ask({ skin: 'panel', title, lines, confirm, cancel: 'Zrušiť', tone: danger ? 'danger' : 'main', run, explain: errorMessage });
  return result && (result.response || true);
}

/** Asks for a text -> the text, or null when it was closed. `save(text)` is `run` from confirmDialog(). `maxLength` 0 = the server tells what is too long,
 *  the browser would silently cut a pasted text. */
export async function promptDialog({ title, text = '', label = '', value = '', confirm = 'Uložiť', cancel = 'Zrušiť', required = false, textarea = false, maxLength = 200, danger = false, save = null }) {
  const result = await ask({
    skin: 'panel', title, lines: [text], confirm, cancel, tone: danger ? 'danger' : 'main', run: save,
    field: { label, value, maxLength, multiline: textarea, required: required && 'Toto pole je povinné.' },
    explain: (error) => errorMessage(error, 'Uloženie zlyhalo. Skontrolujte pripojenie a skúste to znova.'),
  });
  return result && result.value;
}

// ------------------------------------------------------------------- misc utils
export function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function moveItem(list, index, delta) {
  const target = index + delta;
  if (target < 0 || target >= list.length) return;
  const [item] = list.splice(index, 1);
  list.splice(target, 0, item);
}

export function slugify(value) {
  return String(value || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

export const STATUS_META = {
  pending: { label: 'Čaká na schválenie', cls: 'is-pending', icon: 'fa-hourglass-half' },
  approved: { label: 'Schválená', cls: 'is-approved', icon: 'fa-check' },
  cancelled: { label: 'Zrušená', cls: 'is-cancelled', icon: 'fa-ban' },
};

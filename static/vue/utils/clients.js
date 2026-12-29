// Search in the saved clients (admin only) and the state of the chosen one. Everything stays in memory:
// never put a name, phone or e-mail in the address or in the storage of the browser.
const { ref, nextTick, watch } = Vue;

import { normalizeText } from './formatters.js';

/** '+421 900 123 456', '00421900123456' and '0900 123 456' are the same number. */
function nationalDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00421')) return digits.slice(5);
  if (digits.startsWith('421') && digits.length >= 12) return digits.slice(3);
  return digits.replace(/^0+/, '');
}

/** What the typed number may mean while it is still being written ('+42', '+421 9', '0900'). */
function typedDigits(text) {
  const digits = text.replace(/\D/g, '');
  const country = text.trim().startsWith('+') ? digits : (digits.startsWith('00') ? digits.slice(2) : '');
  if (country && '421'.startsWith(country)) return [''];
  if (country.startsWith('421')) return [country.slice(3).replace(/^0/, '')];
  if (country) return [country];
  const plain = digits.replace(/^0+/, '');
  return digits.startsWith('421') && digits.length > 3 ? [plain, digits.slice(3)] : [plain];
}

/** Words with a letter or @ are searched in the name and e-mail, the rest is a phone. */
function splitQuery(query) {
  const words = String(query || '').trim().split(/\s+/).filter(Boolean);
  const isText = (word) => /[@\p{L}]/u.test(word);
  return { texts: words.filter(isText), phone: words.filter((word) => !isText(word)).join(' ') };
}

/** Prepared once per list, so typing stays quick with thousands of clients. */
export const indexClients = (clients) => clients.map((client) => ({
  client,
  name: normalizeText(client.name_surname),
  email: normalizeText(client.email),
  digits: nationalDigits(client.phone),
}));

function rankWord(entry, word) {
  if (` ${entry.name}`.includes(` ${word}`)) return 0;
  if (entry.name.includes(word)) return 1;
  // 'sk' or 'gmail' should not find everybody: the part after @ counts only when it is being written
  return (/[@.]/.test(word) ? entry.email : entry.email.split('@')[0]).includes(word) ? 2 : -1;
}

function rankPhone(entry, numbers) {
  if (!entry.digits) return -1;
  if (numbers.some((number) => entry.digits.startsWith(number))) return 0;
  return numbers.some((number) => entry.digits.includes(number)) ? 1 : -1;
}

/** Clients for the query, the best matches first, otherwise in the given order. */
export function searchClients(index, query) {
  const { texts, phone } = splitQuery(query);
  const words = texts.map(normalizeText);
  const numbers = /\d/.test(phone) ? typedDigits(phone) : null;
  if (!words.length && !numbers) return phone ? [] : index.map((entry) => entry.client);
  const found = [[], [], []];
  for (const entry of index) {
    const ranks = words.map((word) => rankWord(entry, word));
    if (numbers) ranks.push(rankPhone(entry, numbers));
    if (!ranks.includes(-1)) found[Math.max(...ranks)].push(entry.client);
  }
  return found.flat();
}

/** [{ text, hit }] for the template; the parts are always shown as text, never as HTML. */
function split(text, ranges) {
  const parts = [];
  let done = 0;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    if (to <= done) continue;
    if (from > done) parts.push({ text: text.slice(done, from), hit: false });
    parts.push({ text: text.slice(Math.max(from, done), to), hit: true });
    done = to;
  }
  if (done < text.length) parts.push({ text: text.slice(done), hit: false });
  return parts;
}

export function markText(value, query) {
  const text = String(value || '');
  // Position of each searched letter in the original text ('č' may be one or two characters)
  const letters = [...text].reduce((list, char) => {
    const from = list.length ? list[list.length - 1].to : 0;
    const plain = normalizeText(char);
    if (!plain && list.length) list[list.length - 1].to += char.length;
    else list.push({ plain, from, to: from + char.length });
    return list;
  }, []);
  const plain = letters.map((letter) => letter.plain).join('');
  const owner = letters.flatMap((letter) => [...letter.plain].map(() => letter));
  const ranges = splitQuery(query).texts.map(normalizeText).filter(Boolean).flatMap((word) => {
    const start = ` ${plain}`.indexOf(` ${word}`);
    const at = start >= 0 ? start : plain.indexOf(word);
    return at < 0 ? [] : [[owner[at].from, owner[at + word.length - 1].to]];
  });
  return split(text, ranges);
}

/** The e-mail is marked only for the words that are not in the name already. */
export function markEmail(client, query) {
  const name = normalizeText(client.name_surname);
  return markText(client.email, splitQuery(query).texts.filter((word) => !name.includes(normalizeText(word))).join(' '));
}

export function markPhone(value, query) {
  const text = String(value || '');
  const { phone } = splitQuery(query);
  const places = [...text.matchAll(/\d/g)].map((match) => match.index);
  const digits = nationalDigits(text);
  const skipped = places.length - digits.length;
  const number = /\d/.test(phone) ? typedDigits(phone).find((typed) => typed && digits.includes(typed)) : '';
  if (!number) return split(text, []);
  const at = skipped + digits.indexOf(number);
  return split(text, [[places[at], places[at + number.length - 1] + 1]]);
}

/** Contact of a new client from the searched text: a phone, an e-mail, the rest is the name. */
export function contactFrom(query) {
  const { texts, phone } = splitQuery(query);
  const email = texts.find((word) => word.includes('@')) || '';
  const enough = phone.replace(/\D/g, '').length >= 6;
  const name = texts.filter((word) => word !== email);
  if (phone && !enough) name.push(phone);
  return { name_surname: name.join(' '), email, phone: enough ? phone : '' };
}

/** The same word or one letter different; short words only the same. */
function near(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (a[i] === b[i]) i += 1;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

/** Saved clients who may be the new one being written: the same phone, the same e-mail or nearly the same name in any order. */
export function similarClients(index, contact) {
  const wordsOf = (name) => name.split(/\s+/).filter(Boolean);
  const words = wordsOf(normalizeText(contact.name_surname));
  const email = normalizeText(contact.email).trim();
  const digits = nationalDigits(contact.phone);
  const sameName = (theirs) => words.length > 0 && theirs.length === words.length && words.every((word) => theirs.some((other) => near(word, other)));
  const sameContact = (entry) => (email && entry.email === email) || (digits.length >= 6 && entry.digits === digits);
  const found = [...index.filter(sameContact), ...index.filter((entry) => !sameContact(entry) && sameName(wordsOf(entry.name)))];
  return found.slice(0, 3).map((entry) => entry.client);
}

/** 'The same as last time': only while the therapist and the service are still offered. */
export function lastChoice(client, services, therapists) {
  const visit = client?.last || client?.next;
  if (!visit || !therapists.some((item) => item.key === visit.worker && item.visible !== false)) return null;
  const same = services.filter((service) => service.active !== false && service.backend_name === visit.service
    && (service.workers || []).includes(visit.worker));
  const service = same.find((item) => Number(item.duration) === visit.duration) || same[0];
  return service ? { worker: visit.worker, service } : null;
}

/** Chosen client of a form with name_surname, email and phone. `nameField` is the id of its name input, `pickerField` of the search. */
export function useClientChoice(form, nameField, pickerField) {
  const client = ref(null); // a saved one, or { id: '' } for a new one
  const clientQuery = ref('');
  const contactOpen = ref(false); // the contact is being edited in the form
  const clientError = ref([]); // keys of the texts, the picker shows them
  let draft = null; // what was typed for a new client, while its text in the search is not changed
  let checkedAt = 0;

  function fill({ name_surname = '', email = '', phone = '' }) {
    Object.assign(form, { name_surname, email, phone });
  }

  function pickClient(option) {
    draft = null;
    client.value = option;
    clientQuery.value = '';
    contactOpen.value = false;
    fill(option);
  }

  async function editContact() {
    contactOpen.value = true;
    await nextTick();
    // The picker moves the focus to the card first
    setTimeout(() => document.getElementById(nameField)?.focus(), 0);
  }

  function newClient(query) {
    client.value = { id: '' };
    fill(draft && draft.text === query ? draft.contact : contactFrom(query));
    clientQuery.value = '';
    return editContact();
  }

  /** Back to the search; what was typed for a new client is not lost. */
  function clearClient() {
    const { name_surname, email, phone } = form;
    clientQuery.value = client.value && !client.value.id ? [name_surname, phone, email].filter(Boolean).join(' ') : '';
    draft = clientQuery.value ? { text: clientQuery.value, contact: { name_surname, email, phone } } : null;
    client.value = null;
    contactOpen.value = false;
    fill({});
  }

  function forgetClient() {
    clearClient();
    clientQuery.value = '';
    draft = null;
  }

  watch(client, () => { clientError.value = []; });

  /** Before sending. True = a client is chosen. Otherwise nothing may be sent: the found ones are shown, or what was typed becomes
   *  a new client to check, and only another press sends it (not the second click of a double one). */
  async function requireClient(clients) {
    if (client.value) return Date.now() - checkedAt > 700;
    const typed = clientQuery.value.trim();
    if (!typed || searchClients(indexClients(clients), typed).length) {
      clientError.value = [typed ? 'client.choose' : 'client.required'];
      await nextTick();
      document.getElementById(pickerField)?.focus();
      return false;
    }
    client.value = { id: '' };
    contactOpen.value = true;
    fill(draft && draft.text === clientQuery.value ? draft.contact : contactFrom(typed));
    clientQuery.value = '';
    checkedAt = Date.now();
    await nextTick();
    clientError.value = ['client.check', !form.name_surname && 'reservation.errorNoName', !form.email && 'client.noEmail'].filter(Boolean);
    await nextTick();
    // With the name known no keyboard covers the text and the offered clients
    const target = form.name_surname ? document.querySelector('.client-check') : document.getElementById(nameField);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'center' });
    return false;
  }

  return { client, clientQuery, contactOpen, clientError, requireClient, pickClient, newClient, editContact, clearClient, forgetClient };
}

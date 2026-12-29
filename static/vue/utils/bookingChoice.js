// The unfinished booking and the last sent one survive a reload of the page: therapist, massage, day and time.
// Kept only in this browser tab. Never put the name, email, phone or note here.

import { addDays } from './booking.js';

const STORAGE_KEY = 'booking_choice';
const SENT_KEY = 'booking_sent';

const text = (value) => (typeof value === 'string' ? value : '');

function read(key) {
  try { return JSON.parse(sessionStorage.getItem(key)); } catch (e) { return null; }
}
function write(key, value) {
  try { sessionStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
}
function forget(key) {
  try { sessionStorage.removeItem(key); } catch (e) { /* ignore */ }
}

export const forgetChoice = () => forget(STORAGE_KEY);

/** `role` is 'guest' / 'client' / 'admin', see dropForeignChoice. */
export function rememberChoice({ role, worker, service, date, slot }) {
  if (!worker) {
    forgetChoice();
    return;
  }
  write(STORAGE_KEY, { role, worker, service, date, slot });
}

/** Always plain strings; date and slot only in the right format. The offer has to be checked by the caller. */
function recall(key) {
  const saved = read(key);
  if (!saved || typeof saved !== 'object') return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text(saved.date)) && addDays(saved.date, 0) === saved.date ? saved.date : '';
  return {
    role: text(saved.role),
    mail: text(saved.mail),
    worker: text(saved.worker),
    service: text(saved.service),
    date,
    slot: date && /^\d{2}:\d{2}$/.test(text(saved.slot)) ? saved.slot : '',
  };
}

export const recallChoice = () => recall(STORAGE_KEY);

/** The sent reservation for the final screen (`mail` = whether the e-mail went out, `client_email` of the answer); a client who lost it could book the same massage twice. */
export const rememberSent = ({ role, worker, service, date, slot, mail }) => write(SENT_KEY, { role, worker, service, date, slot, mail });
export const forgetSent = () => forget(SENT_KEY);
export function recallSent() {
  const saved = recall(SENT_KEY);
  return saved && saved.service && saved.slot ? saved : null;
}

/** The choice of a signed-in person ends with the sign-in; a guest may sign in during the booking.
 *  The sent reservation ends with any change of the account. */
export function dropForeignChoice(role) {
  const saved = recallChoice();
  if (!saved || (saved.role !== 'guest' && saved.role !== role)) forgetChoice();
  if (recallSent()?.role !== role) forgetSent();
}

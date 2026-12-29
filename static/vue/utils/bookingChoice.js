// The unfinished booking survives a reload of the page: therapist, massage, day and time.
// Kept only in this browser tab. Never put the name, email, phone or note here.

import { addDays } from './booking.js';

const STORAGE_KEY = 'booking_choice';

const text = (value) => (typeof value === 'string' ? value : '');

export function forgetChoice() {
  try { sessionStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
}

/** `role` is 'guest' / 'client' / 'admin', see dropForeignChoice. */
export function rememberChoice({ role, worker, service, date, slot }) {
  if (!worker) {
    forgetChoice();
    return;
  }
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ role, worker, service, date, slot }));
  } catch (e) { /* ignore */ }
}

/** Always plain strings; date and slot only in the right format. The offer has to be checked by the caller. */
export function recallChoice() {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY)); } catch (e) { saved = null; }
  if (!saved || typeof saved !== 'object') return null;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text(saved.date)) && addDays(saved.date, 0) === saved.date ? saved.date : '';
  return {
    role: text(saved.role),
    worker: text(saved.worker),
    service: text(saved.service),
    date,
    slot: date && /^\d{2}:\d{2}$/.test(text(saved.slot)) ? saved.slot : '',
  };
}

/** The choice of a signed-in person ends with the sign-in. A guest may sign in during the booking. */
export function dropForeignChoice(role) {
  const saved = recallChoice();
  if (!saved || (saved.role !== 'guest' && saved.role !== role)) forgetChoice();
}

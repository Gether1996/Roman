import { store } from '../store.js';
import { localizedBackendMessage } from './api.js';
import { escapeHtml, phoneHref } from './formatters.js';

/** After an approval or a cancellation from /all_reservations/ or the calendar: did the e-mail really reach the client?
 *  When it did not, somebody has to call, so that stays on the screen until it is closed. `what` = 'approved' | 'cancelled' */
export async function tellResult(t, what, response, { phone, email }) {
  if (response.status !== 'success') { // e.g. deleted meanwhile
    await tellRefused(t, { data: response });
    return;
  }
  if (response.client_email === 'sent') {
    store.notify(t(`admin.${what}Sent`));
    return;
  }
  if (response.client_email === 'past') { // it was over meanwhile, nothing is sent
    store.notify(t(`admin.${what}Done`));
    return;
  }
  const failed = response.client_email === 'failed';
  await window.Swal.fire({
    icon: failed ? 'warning' : 'info',
    title: t(`admin.${what}Done`),
    html: `<p>${t(`admin.${what}${failed ? 'Failed' : 'NoEmail'}`)}</p>${phone ? `<p><a class="booking-link" href="${phoneHref(phone)}">${escapeHtml(phone)}</a></p>` : ''}${failed ? `<p>${escapeHtml(email)}</p>` : ''}`,
    confirmButtonText: t('common.close'),
    confirmButtonColor: '#0f7e7a',
  });
}

/** Asks before a cancellation by the salon -> the message for the client, or null when it should stay. `text` says whose and when. */
export async function askCancelMessage(t, text, email) {
  const result = await window.Swal.fire({
    title: t('profile.cancelConfirm'),
    text,
    input: 'text',
    inputLabel: t(email ? 'admin.messageForClient' : 'admin.cancelReason'),
    inputAttributes: { maxlength: 254 },
    showCancelButton: true,
    confirmButtonText: t('profile.cancelReservation'),
    cancelButtonText: t('reservation.back'),
    confirmButtonColor: '#b45309',
  });
  return result.isConfirmed ? (result.value || '') : null;
}

/** Why the server refused it. That somebody has approved it meanwhile is not a mistake. */
export function tellRefused(t, error) {
  return window.Swal.fire({
    icon: error.data?.error_code === 'ALREADY_APPROVED' ? 'info' : 'error',
    title: localizedBackendMessage(error.data, store.language, t('reservation.failed')),
    confirmButtonText: t('common.close'),
    confirmButtonColor: '#0f7e7a',
  });
}

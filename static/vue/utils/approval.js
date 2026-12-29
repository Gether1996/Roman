import { store } from '../store.js';
import { escapeHtml, phoneHref } from './formatters.js';

/** After an approval from /all_reservations/ or the calendar: did the confirmation really reach the client?
 *  When it did not, somebody has to call, so that stays on the screen until it is closed. */
export async function tellApproved(t, response, { phone, email }) {
  if (response.client_email === 'sent') {
    store.notify(t('admin.approvedSent'));
    return;
  }
  const failed = response.client_email === 'failed';
  await window.Swal.fire({
    icon: failed ? 'warning' : 'info',
    title: t('admin.approvedDone'),
    html: `<p>${t(failed ? 'admin.approvedFailed' : 'admin.approvedNoEmail')}</p>${phone ? `<p><a class="booking-link" href="${phoneHref(phone)}">${escapeHtml(phone)}</a></p>` : ''}${failed ? `<p>${escapeHtml(email)}</p>` : ''}`,
    confirmButtonText: t('common.close'),
    confirmButtonColor: '#0f7e7a',
  });
}

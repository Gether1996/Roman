import { store } from '../store.js';
import { localizedBackendMessage } from './api.js';
import { ask, tell } from './ask.js';
import { phoneHref } from './formatters.js';

/** After an approval or a cancellation from /all_reservations/ or the calendar: did the e-mail really reach the client?
 *  When it did not, somebody has to call, so that stays on the screen until it is closed. `what` = 'approved' | 'cancelled' */
export function tellResult(t, what, response, { phone, email }) {
  if (response.client_email === 'sent' || response.client_email === 'past') { // past: it was over meanwhile, nothing is sent
    store.notify(t(`admin.${what}${response.client_email === 'sent' ? 'Sent' : 'Done'}`));
    return null;
  }
  const failed = response.client_email === 'failed';
  return tell({
    title: t(`admin.${what}Done`),
    lines: [t(`admin.${what}${failed ? 'Failed' : 'NoEmail'}`), phone && { text: phone, href: phoneHref(phone) }, failed && email],
  });
}

/** Cancellation by the salon, sent by `run(message)`. `text` says whose reservation and when. */
export const askCancel = (t, text, email, run) => ask({
  title: t('profile.cancelConfirm'),
  lines: [text],
  field: { label: t(email ? 'admin.messageForClient' : 'admin.cancelReason'), maxLength: 254, multiline: true },
  confirm: t('profile.cancelReservation'),
  cancel: t('reservation.back'),
  tone: 'danger',
  run,
});

/** Why the server refused it, e.g. somebody has approved or cancelled it meanwhile. */
export const tellRefused = (t, error) => tell({ title: localizedBackendMessage(error.data, store.language, t('timeOff.failed')) });

// One window for every question and result, on the website and in /sprava/. AskWindows.js draws it.
const { reactive } = Vue;

import { store } from '../store.js';
import { messages } from '../messages.js';
import { localizedBackendMessage } from './api.js';

export const asked = reactive([]);
let lastId = 0;

/** Sends something while its window (`busy`, `error`) waits. -> { response } or { error } when the window has nothing more to do,
 *  null when it stays open: a second tap, or a failure that is worth another try. */
export async function sendFrom(win, run, explain) {
  if (win.busy) return null;
  win.busy = true;
  win.error = '';
  try {
    const response = await run();
    if (response?.status === 'error') throw Object.assign(new Error('Refused'), { status: 404, data: response });
    return { response };
  } catch (error) {
    if ([404, 409].includes(error.status)) return { error }; // it is different now, trying again would not help
    win.error = explain(error);
    return null;
  } finally {
    win.busy = false;
  }
}

/** Opens the window -> { value, response }, or null when it was closed. Everything is shown as a text, never as HTML.
 *  - title, lines: [text | { text, strong, href }], confirm and cancel: labels, without `cancel` there is only one button
 *  - field: { label (the title when missing), value, maxLength, multiline, required: 'text of the error' }
 *  - options: [{ value, label, hint }], one of them has to be chosen
 *  - run(value): sent from the open window; after a failure it stays with what was typed. What the server has refused for good is thrown.
 *  - tone: 'main' | 'danger', skin: 'web' | 'panel', stay: not closed by going to another page */
export function ask({ field = null, options = null, lines = [], tone = 'main', skin = 'web', ...rest }) {
  return new Promise((resolve, reject) => {
    lastId += 1;
    asked.push({
      id: lastId, field, options, tone, skin, ...rest, lines: lines.filter(Boolean).map((line) => (line.text ? line : { text: line })),
      value: field ? field.value || '' : null, busy: false, error: '', fieldError: '', resolve, reject,
    });
  });
}

/** Something that has to be read: stays until it is closed. */
export const tell = (options) => ask({ stay: true, ...options });

const drop = (win) => asked.splice(asked.findIndex((one) => one.id === win.id), 1);

export function closeAsked(win) {
  if (win.busy) return;
  drop(win);
  win.resolve(null);
}

/** After going to another page the questions of the previous one make no sense. */
export const closeQuestions = () => asked.filter((win) => !win.stay).forEach(closeAsked);

export async function confirmAsked(win) {
  const { field, run, value } = win;
  if (field?.required && !value.trim()) {
    win.fieldError = field.required;
    return;
  }
  if (!run) {
    drop(win);
    win.resolve({ value });
    return;
  }
  const failed = messages[win.skin === 'panel' ? 'sk' : store.language].timeOff.failed;
  const explain = win.explain || ((error) => localizedBackendMessage(error.data, win.skin === 'panel' ? 'sk' : store.language, failed));
  const result = await sendFrom(win, () => run(value), explain);
  if (!result) return;
  drop(win);
  if (result.error) win.reject(result.error);
  else win.resolve({ value, response: result.response });
}

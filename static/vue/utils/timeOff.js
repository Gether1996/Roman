import { daysBetween } from './dates.js';

const scopeOf = (item) => (item.whole_day ? 'whole' : `${item.time_from || ''}-${item.time_to || ''}`);
const overlap = (a, b) => a.whole_day || b.whole_day || (a.time_from < b.time_to && b.time_from < a.time_to);

function makeRow(items) {
  const first = items[0];
  const dates = [...new Set(items.map((item) => item.date_iso))];
  return {
    key: `${items.length > 1 ? 'g' : 'd'}${first.id}`,
    ids: items.map((item) => item.id),
    worker: first.worker,
    from: dates[0],
    to: dates[dates.length - 1],
    days: dates.length,
    whole: first.whole_day,
    time_from: first.time_from,
    time_to: first.time_to,
    repeated: items.length > dates.length,
    crossed: items.some((item) => item.crossed),
    children: [],
  };
}

/** Days in a row with the same therapist and hours are one row, its `children` are the single records.
 *  Repeated and overlapping records are only marked, nothing is merged in the data. */
export function groupDays(records) {
  const perDay = new Map();
  const items = records.map((item) => ({ ...item, crossed: false }));
  items.forEach((item) => {
    const key = `${item.worker}|${item.date_iso}`;
    perDay.set(key, [...(perDay.get(key) || []), item]);
  });
  perDay.forEach((day) => day.forEach((item) => {
    item.crossed = day.some((other) => scopeOf(other) !== scopeOf(item) && overlap(item, other));
  }));

  const runs = [];
  const open = new Map();
  items.sort((a, b) => a.date_iso.localeCompare(b.date_iso) || a.id - b.id).forEach((item) => {
    const key = `${item.worker}|${scopeOf(item)}`;
    const run = open.get(key);
    if (run && daysBetween(run[run.length - 1].date_iso, item.date_iso) <= 1) run.push(item);
    else {
      const next = [item];
      open.set(key, next);
      runs.push(next);
    }
  });
  return runs.map((run) => ({ ...makeRow(run), children: run.length > 1 ? run.map((item) => makeRow([item])) : [] }));
}

export const byDate = (a, b) => a.from.localeCompare(b.from) || (a.time_from || '').localeCompare(b.time_from || '');
export const byWorker = (a, b) => b.worker.localeCompare(a.worker); // Roman, Evka as everywhere on the web
export const byType = (a, b) => Number(b.whole) - Number(a.whole) || (a.time_from || '').localeCompare(b.time_from || '');

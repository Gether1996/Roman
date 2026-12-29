// Pure helpers of the booking page: which starts fit a massage, the calendar grid and dates.
// Dates are 'YYYY-MM-DD' strings and are calculated in UTC, so summer time never moves a day.

const DAY = 24 * 60 * 60 * 1000;
const STEP = 15;

const toUtc = (iso) => {
  const [year, month, day] = String(iso).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
};
const toMinutes = (time) => {
  const [hours, minutes] = String(time).split(':').map(Number);
  return hours * 60 + minutes;
};
const toTime = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

export const addDays = (iso, days) => new Date(toUtc(iso) + days * DAY).toISOString().slice(0, 10);
export const daysBetween = (from, to) => Math.round((toUtc(to) - toUtc(from)) / DAY);
export const mondayOf = (iso) => addDays(iso, -((new Date(toUtc(iso)).getUTCDay() + 6) % 7));
export const addMinutes = (time, minutes) => toTime(toMinutes(time) + Number(minutes));

/** Today on the clock of the visitor. */
export const todayIso = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
};

/** /check_available_slots/ returns every start with 30 free minutes. A longer massage
 *  fits when all the starts T, T+15 … T+(duration−30) are in that list. */
export function startsFor(slots, duration) {
  const free = new Set(slots);
  return slots.filter((slot) => {
    for (let shift = STEP; shift <= duration - 30; shift += STEP) {
      if (!free.has(addMinutes(slot, shift))) return false;
    }
    return true;
  });
}

/** False = the day surely has no room for the massage; true still has to be checked by its times.
 *  `count` is available_count from /check_available_slots_ahead/ (separate 30-minute windows). */
export const mayFit = (count, duration) => Number(count) >= Math.max(1, Math.floor((duration - 15) / 30));

/** Times by part of the day; one row = one hour with fixed :00 :15 :30 :45 columns (null = taken). */
export function groupStarts(starts) {
  const quarterly = starts.every((slot) => toMinutes(slot) % STEP === 0);
  const hourOf = (slot) => Math.floor(toMinutes(slot) / 60);
  const cells = (slots) => {
    if (!quarterly) return slots;
    const listed = new Set(slots);
    return [...new Set(slots.map(hourOf))].flatMap((hour) => [0, 15, 30, 45].map((minute) => {
      const time = toTime(hour * 60 + minute);
      return listed.has(time) ? time : null;
    }));
  };
  return [
    { key: 'morning', slots: starts.filter((slot) => hourOf(slot) < 12) },
    { key: 'afternoon', slots: starts.filter((slot) => hourOf(slot) >= 12 && hourOf(slot) < 17) },
    { key: 'evening', slots: starts.filter((slot) => hourOf(slot) >= 17) },
  ].filter((group) => group.slots.length).map((group) => ({ key: group.key, cells: cells(group.slots) }));
}

function part(iso, lang, options) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'sk-SK', { timeZone: 'UTC', ...options }).format(new Date(toUtc(iso)));
}

export const monthName = (iso, lang, style = 'long') => part(iso, lang, { month: style });

/** 'štvrtok 31. 12.' / 'Thursday 31 December' */
export function dayDate(iso, lang) {
  if (!iso) return '';
  const [, month, day] = iso.split('-').map(Number);
  const weekday = part(iso, lang, { weekday: 'long' });
  return lang === 'en' ? `${weekday} ${day} ${monthName(iso, lang)}` : `${weekday} ${day}. ${month}.`;
}

/** 'štvrtok 31. 12. 2026' / 'Thursday 31 December 2026' */
export const longDate = (iso, lang) => (iso ? `${dayDate(iso, lang)} ${iso.slice(0, 4)}` : '');

/** '31. 12. 2026' / '31 Dec 2026' */
export function plainDate(iso, lang) {
  const [year, month, day] = iso.split('-').map(Number);
  return lang === 'en' ? `${day} ${monthName(iso, lang, 'short')} ${year}` : `${day}. ${month}. ${year}`;
}

/** 'št 31. 12.' / 'Thu 31 Dec' */
export function shortDate(iso, lang) {
  if (!iso) return '';
  const [, month, day] = iso.split('-').map(Number);
  const weekday = part(iso, lang, { weekday: 'short' });
  return lang === 'en' ? `${weekday} ${day} ${monthName(iso, lang, 'short')}` : `${weekday} ${day}. ${month}.`;
}

/** Names of the days for the calendar header, Monday first. */
export function weekdayNames(lang) {
  return [0, 1, 2, 3, 4, 5, 6].map((day) => part(addDays('2024-01-01', day), lang, { weekday: 'short' }));
}

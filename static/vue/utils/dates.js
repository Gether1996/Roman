// All dates from the backend are naive Bratislava local time, exchanged as ISO
// strings. We never pass them through `new Date()` (that would shift them by the
// browser's time zone) – we only re-arrange the parts.

export const TZ = 'Europe/Bratislava';

/** Current date/time parts in Slovakia, regardless of the browser's time zone. */
export function nowParts() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value || '00';
  return { y: get('year'), m: get('month'), d: get('day'), hh: get('hour'), mm: get('minute'), ss: get('second') };
}

/** Today in Slovakia as YYYY-MM-DD. */
export function todayISO() {
  const p = nowParts();
  return `${p.y}-${p.m}-${p.d}`;
}

/** Now in Slovakia as naive ISO YYYY-MM-DDTHH:MM:SS (for FullCalendar `now`). */
export function nowISO() {
  const p = nowParts();
  return `${p.y}-${p.m}-${p.d}T${p.hh}:${p.mm}:${p.ss}`;
}

const asUTC = (iso) => {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
};

export function addDaysISO(iso, days) {
  return new Date(asUTC(iso) + days * 86400000).toISOString().slice(0, 10);
}

/** Whole days from one ISO date to another. */
export const daysBetween = (from, to) => Math.round((asUTC(to) - asUTC(from)) / 86400000);

/** 0 = Sunday */
export const weekdayIndex = (iso) => new Date(asUTC(iso)).getUTCDay();

/** English name = the key under which the working days are stored; the text on the screen is `days.<key>` in messages.js. */
export const DAY_KEYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Which form a number needs: days.count.one / few / many ("1 deň", "3 dni", "5 dní"; in English few = many). */
export const pluralForm = (n) => (n === 1 ? 'one' : n >= 2 && n <= 4 ? 'few' : 'many');

// ---- Texts of dates, the same everywhere: the day before the month, no zeros in front, the time in 24 hours.

function part(iso, lang, options) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'sk-SK', { timeZone: 'UTC', ...options }).format(new Date(asUTC(iso)));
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
  return [0, 1, 2, 3, 4, 5, 6].map((day) => part(addDaysISO('2024-01-01', day), lang, { weekday: 'short' }));
}

/** 'DD.MM.YYYY HH:MM:SS' of the older addresses -> 'YYYY-MM-DDTHH:MM' */
export function isoOf(text) {
  const [day, time = ''] = String(text || '').split(' ');
  const iso = day.split('.').reverse().join('-');
  return time ? `${iso}T${time.slice(0, 5)}` : iso;
}

/** What somebody types into a date filter as the server has it ("DD.MM.YYYY"), also a part of it: "5. 1. 2027" and "5 Jan 2027" -> "05.01.2027". */
export function typedDate(text) {
  return String(text || '')
    .replace(/(\d{1,2})\s*([a-z]{3})[a-z]*\.?/i, (all, day, month) => {
      const index = 'janfebmaraprmayjunjulaugsepoctnovdec'.indexOf(month.toLowerCase());
      return index % 3 ? all : `${day}.${index / 3 + 1}.`;
    })
    .replace(/\s/g, '')
    .replace(/(^|\D)(\d)(?=\.)/g, (all, before, digit) => `${before}0${digit}`);
}

/** '31. 12. 2026 9:05' / '31 Dec 2026 9:05' of 'YYYY-MM-DDTHH:MM' */
export const dateTime = (iso, lang) => `${plainDate(iso.slice(0, 10), lang)} ${Number(iso.slice(11, 13))}:${iso.slice(14, 16)}`;

/** Day or period with the days of the week: "st 10. – pi 12. 2. 2027", "Wed 10 – Fri 12 Feb 2027".
 *  `t(key)` translates, `lang` is sk or en. Only the dash may break the line. */
export function formatPeriod(from, to, t, lang) {
  const nbsp = (text) => text.replace(/ /g, '\u00a0');
  const part = (iso, withMonth, withYear) => {
    const [year, month, day] = iso.split('-').map(Number);
    const name = t(`days.short.${DAY_KEYS[weekdayIndex(iso)]}`);
    if (lang === 'en') {
      return nbsp(`${name} ${day}${withMonth ? ` ${monthName(iso, lang, 'short')}` : ''}${withYear ? ` ${year}` : ''}`);
    }
    return nbsp(`${name.toLowerCase()} ${day}.${withMonth ? ` ${month}.` : ''}${withYear ? ` ${year}` : ''}`);
  };
  if (from === to) return part(to, true, true);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${part(from, from.slice(0, 7) !== to.slice(0, 7), !sameYear)}\u00a0– ${part(to, true, true)}`;
}

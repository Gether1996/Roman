/** What /calendar_view_admin/ and /sprava/kalendar have in common. Names of clients go in only as text. */

const MORNING = 7;
const pad = (n) => String(n).padStart(2, '0');

export const isPhoneCalendar = () => window.innerWidth < 720;

/** Date from FullCalendar -> 'YYYY-MM-DDTHH:MM' of the wall clock, so it can be compared as a text. */
export const localISO = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

function dayLabel(date, language) {
  return language === 'en'
    ? date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
    : date.toLocaleDateString('sk', { weekday: 'short', day: 'numeric', month: 'numeric' });
}

/** Title that fits between the buttons on a phone: "st 30. 12.", "28. 12. – 3. 1.", "december 2026" */
export function shortTitle(view, language) {
  const last = new Date(view.currentEnd.getFullYear(), view.currentEnd.getMonth(), view.currentEnd.getDate() - 1);
  if (view.type === 'dayGridMonth') return view.currentStart.toLocaleDateString(language === 'en' ? 'en-GB' : 'sk', { month: 'long', year: 'numeric' });
  if (localISO(last) <= localISO(view.currentStart)) return dayLabel(view.currentStart, language);
  const short = (d) => (language === 'en' ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : `${d.getDate()}. ${d.getMonth() + 1}.`);
  return `${short(view.currentStart)} – ${short(last)}`;
}

/** { day: 'st 30. 12.', time: '9:00' } of 'YYYY-MM-DDTHH:MM' */
export function whenParts(iso, language) {
  const [year, month, day, hours, minutes] = iso.split(/[-T:]/).map(Number);
  return { day: dayLabel(new Date(year, month - 1, day), language), time: `${hours}:${pad(minutes)}` };
}

/** What the open day or week holds. `now` and `known` (the next reservation as the server knows it) are 'YYYY-MM-DDTHH:MM…'.
 *  -> empty, next (where to go from an empty day), firstHour (of the first reservation that is not over yet) */
export function readCalendar(calendar, now, known = '') {
  const from = localISO(calendar.view.currentStart);
  const to = localISO(calendar.view.currentEnd);
  const all = calendar.getEvents().filter((e) => e.display !== 'background' && e.start).map((e) => ({
    start: localISO(e.start), end: localISO(e.end || e.start), cancelled: e.extendedProps.status_key === 'cancelled',
  })).sort((a, b) => a.start.localeCompare(b.start));
  const here = all.filter((e) => e.start >= from && e.start < to);
  const later = all.filter((e) => !e.cancelled && e.start >= to && e.start >= now).map((e) => e.start);
  if (known && known >= to) later.push(known.slice(0, 16));
  const hours = (list) => list.map((e) => Number(e.start.slice(11, 13)));
  const left = hours(here.filter((e) => e.end > now));
  return {
    empty: !here.length,
    next: later.sort()[0] || '',
    firstHour: here.length ? Math.max(MORNING, Math.min(...(left.length ? left : hours(here)), 21)) : MORNING,
  };
}

/** On a phone the free morning is folded, so the first reservation is right under the buttons -> is it folded? */
export function foldMorning(calendar, state, wanted) {
  const fold = wanted && calendar.view.type.startsWith('timeGrid') && state.firstHour > MORNING;
  const time = `${pad(fold ? state.firstHour : MORNING)}:00:00`;
  if (calendar.getOption('slotMinTime') !== time) calendar.setOption('slotMinTime', time);
  return fold;
}

/** FullCalendar shows nothing at all when this returns undefined, so every view needs its content.
 *  Day and week: "10:00 – 11:00 Roman" first, then the name, so the therapist is never the part that is cut off.
 *  A narrow column leaves out the end, half an hour has one line and the therapist is told by the colour (vue-app.css, .cal-event). */
export function eventContent(arg, worker, waiting = false, color = '') {
  const part = (tag, name, text) => {
    const element = document.createElement(tag);
    element.className = name;
    element.textContent = text;
    return element;
  };
  const time = (date) => `${date.getHours()}:${pad(date.getMinutes())}`;
  const { start, end, title } = arg.event;
  if (arg.view.type === 'dayGridMonth') { // in the narrow days of a phone only the time stays
    const row = part('div', 'cal-month-event', '');
    const dot = part('i', `cal-dot${waiting ? ' is-waiting' : ''}`, '');
    dot.style.setProperty(waiting ? '--who' : 'background', waiting ? color : arg.event.backgroundColor);
    row.append(dot, part('b', '', time(start)), part('span', '', title));
    row.title = `${time(start)}, ${worker}, ${title}`;
    return { domNodes: [row] };
  }
  const wrap = part('div', `cal-event${end && end - start <= 30 * 60000 ? ' is-short' : ''}`, '');
  if (waiting) { // amber, the stripe on the left keeps the colour of the therapist
    wrap.classList.add('is-waiting');
    wrap.style.setProperty('--who', color);
  }
  const when = part('span', 'cal-event-when', '');
  when.append(part('b', '', time(start)));
  if (end) when.append(part('span', 'cal-event-end', ` – ${time(end)}`));
  when.append(' ', part('span', 'cal-event-who', worker));
  wrap.append(when, part('strong', 'cal-event-name', title));
  wrap.title = `${time(start)}${end ? ` – ${time(end)}` : ''}, ${worker}, ${title}`;
  return { domNodes: [wrap] };
}

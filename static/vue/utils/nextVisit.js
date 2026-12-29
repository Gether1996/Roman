// Weeks offered for the next appointment after a visit ("Ďalší termín" in /sprava/).
import { addDaysISO, daysBetween } from './dates.js';

const OFFERED = [1, 2, 3, 4];
const USUAL = 2;

/** { from, moved, weeks: [{ weeks, date }], usual } – the same day of the week, never in the past.
 *  After an older visit the weeks are counted from the last such day (`moved`), all of its own would be over. */
export function weeksAfter(date, today) {
  const age = daysBetween(date, today);
  const moved = age > USUAL * 7;
  const from = moved ? addDaysISO(date, Math.floor(age / 7) * 7) : date;
  const weeks = OFFERED.map((count) => ({ weeks: count, date: addDaysISO(from, count * 7) })).filter((week) => week.date >= today);
  return { from, moved, weeks, usual: addDaysISO(from, USUAL * 7) };
}

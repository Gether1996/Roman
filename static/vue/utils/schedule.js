const { computed, reactive, ref } = Vue;

import { fetchJSON } from './api.js';
import { DAY_KEYS } from './dates.js';

/** Monday first. `day` = key of the hours and of the text on the screen, `name` = how the working day is stored whatever the language is. */
export const WEEK = [...DAY_KEYS.slice(1), DAY_KEYS[0]].map((day) => ({ day, name: day[0].toUpperCase() + day.slice(1) }));

const copy = (value) => JSON.parse(JSON.stringify(value));
const sameDays = (a, b) => a.length === b.length && a.every((name) => b.includes(name));

/** Working hours and time off for /settings_view/ and /sprava/rozvrh: loading, what has been changed, checks and saving. */
export function useSchedule() {
  const loading = ref(true);
  const failed = ref(false);
  const workers = reactive({ Roman: null, Evka: null });
  const originals = reactive({ Roman: null, Evka: null });
  const saving = reactive({ Roman: false, Evka: false });
  const daysOff = ref([]);

  const works = (key, name) => workers[key].working_days.includes(name);
  const sameHours = (key) => WEEK.every(({ day }) => ['start', 'end'].every((edge) => workers[key].hours[day][edge] === originals[key].hours[day][edge]));
  const isDirty = (key) => !!workers[key] && (workers[key].days_ahead !== originals[key].days_ahead
    || !sameDays(workers[key].working_days, originals[key].working_days) || !sameHours(key));
  const anyDirty = computed(() => ['Roman', 'Evka'].some(isDirty));

  /** Also without a visible loading, after the time off has changed; hours being edited are never overwritten. */
  async function load(quiet = false) {
    if (!quiet) loading.value = true;
    try {
      const data = await fetchJSON('/api/settings-bootstrap/');
      ['Roman', 'Evka'].forEach((key) => {
        if (isDirty(key)) return;
        workers[key] = copy(data[key.toLowerCase()]);
        originals[key] = copy(data[key.toLowerCase()]);
      });
      daysOff.value = data.turned_off_days || [];
      failed.value = false;
    } catch (error) {
      failed.value = true;
      throw error;
    } finally {
      loading.value = false;
    }
  }

  function toggleDay(key, name) {
    const days = workers[key].working_days;
    workers[key].working_days = works(key, name) ? days.filter((other) => other !== name) : [...days, name];
  }

  function copyFrom(target, source) {
    workers[target].working_days = [...workers[source].working_days];
    workers[target].hours = copy(workers[source].hours);
  }

  function discard(key) {
    workers[key] = copy(originals[key]);
  }

  const daysAheadOk = (key) => Number.isInteger(workers[key].days_ahead) && workers[key].days_ahead >= 1 && workers[key].days_ahead <= 365;
  const hoursOk = (key, { day, name }, alsoOff = false) => {
    const { start, end } = workers[key].hours[day];
    return (!alsoOff && !works(key, name)) || (!!start && !!end && end > start);
  };
  const isValid = (key) => daysAheadOk(key) && WEEK.every((item) => hoursOk(key, item));

  async function save(key) {
    // Unfinished hours of a day that is off are not worth keeping
    WEEK.filter((item) => !hoursOk(key, item, true)).forEach(({ day }) => { workers[key].hours[day] = { ...originals[key].hours[day] }; });
    const state = copy(workers[key]);
    // Switching a day off and on again is no change, so it keeps the stored order
    if (sameDays(state.working_days, originals[key].working_days)) state.working_days = [...originals[key].working_days];
    else state.working_days = WEEK.map(({ name }) => name).filter((name) => state.working_days.includes(name));
    const slug = key.toLowerCase();
    const body = { [`days_ahead_${slug}`]: state.days_ahead, [`selected_days_${slug}`]: state.working_days };
    WEEK.forEach(({ day }) => {
      body[`time_from_${slug}_${day}`] = state.hours[day].start;
      body[`time_to_${slug}_${day}`] = state.hours[day].end;
    });
    saving[key] = true;
    try {
      await fetchJSON('/save_settings/', { method: 'POST', body: JSON.stringify(body) });
      originals[key] = state;
    } finally {
      saving[key] = false;
    }
  }

  return { loading, failed, workers, saving, daysOff, load, works, isDirty, anyDirty, toggleDay, copyFrom, discard, daysAheadOk, hoursOk, isValid, save };
}

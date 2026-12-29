/** Bigger files that only some pages need, loaded when such a page opens. */

const CALENDAR = '/static/scripts/fullcalendar-6.1.9/dist/index.global.min.js';
const CALENDAR_LANGUAGES = '/static/scripts/fullcalendar-6.1.9/packages/core/locales-all.global.min.js';
let calendarReady = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = () => {
      script.remove();
      reject(new Error(`Could not load ${src}`));
    };
    document.head.append(script);
  });
}

/** window.FullCalendar with all languages. After a failure the next call tries again. */
export function loadFullCalendar() {
  calendarReady = calendarReady || loadScript(CALENDAR)
    .then(() => loadScript(CALENDAR_LANGUAGES))
    .catch((error) => {
      calendarReady = null;
      throw error;
    });
  return calendarReady;
}

/** Adds /static/css/<name>.css in the order of the calls, before the styles added by scripts. A failure does not stop the page. */
export function loadStyle(name) {
  return new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = `/static/css/${name}.css`;
    link.onload = resolve;
    link.onerror = resolve;
    [...document.head.querySelectorAll('link[rel="stylesheet"]')].pop().after(link);
  });
}

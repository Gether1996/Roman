const NAV_SPACE = 104;

let homeLoaded = Promise.resolve();

/** HomeView reports its data request here: photos and reviews change the page
 *  height, so scrolling earlier would stop at the wrong place. */
export function setHomeLoading(promise) {
  homeLoaded = promise.catch(() => null);
}

/** Scroll to a homepage section and move the keyboard focus to its heading. */
export async function scrollToHomeSection(id) {
  await Vue.nextTick();
  await Promise.race([homeLoaded, new Promise((resolve) => { setTimeout(resolve, 3000); })]);
  await Vue.nextTick();

  const element = document.getElementById(id);
  if (!element) return;
  // Smooth or instant is decided in CSS (html { scroll-behavior }).
  window.scrollTo({ top: element.getBoundingClientRect().top + window.scrollY - NAV_SPACE });
  const heading = element.querySelector('h1, h2, h3') || element;
  heading.setAttribute('tabindex', '-1');
  heading.focus({ preventScroll: true });
}

const { watch, nextTick, onMounted, onBeforeUnmount } = Vue;

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)';
const isShown = (el) => !!el && el !== document.body && el.isConnected && el.getClientRects().length > 0;

const opened = []; // the last one is on the top, only that one listens to the keyboard
let returning = null; // where the focus goes from the window that is just closing; the next one may take it over

function onKeydown(event) {
  const top = opened[opened.length - 1];
  if (!top || event.isComposing) return;
  if (event.key === 'Escape') {
    if (document.querySelector('.adm-popover')) return; // an open list or calendar closes first
    event.preventDefault();
    top.close();
  } else if (event.key === 'Tab') {
    top.keepInside(event);
  }
}

/** The window fits above the keyboard of a phone (--view-* in vue-app.css). Not while the page is zoomed with fingers. */
function fitScreen() {
  const view = window.visualViewport;
  const { style } = document.documentElement;
  if (!view || view.scale > 1.01) {
    style.removeProperty('--view-top');
    style.removeProperty('--view-height');
    return;
  }
  const changed = style.getPropertyValue('--view-height') !== `${view.height}px`;
  style.setProperty('--view-top', `${view.offsetTop}px`);
  style.setProperty('--view-height', `${view.height}px`);
  const field = document.activeElement;
  if (changed && field?.matches('input, textarea') && opened.some((one) => one.contains(field))) field.scrollIntoView({ block: 'nearest', behavior: 'instant' });
}

function enter(one) {
  if (!opened.length) {
    const root = document.documentElement;
    root.style.scrollbarGutter = window.innerWidth > root.clientWidth ? 'stable' : ''; // nothing jumps when the scrollbar goes
    root.classList.add('has-window'); // the page behind stays where it is
    document.addEventListener('keydown', onKeydown);
    window.visualViewport?.addEventListener('resize', fitScreen);
    window.visualViewport?.addEventListener('scroll', fitScreen);
    fitScreen();
  }
  opened.push(one);
}

function leave(one) {
  opened.splice(opened.indexOf(one), 1);
  if (opened.length) return;
  const root = document.documentElement;
  root.style.scrollbarGutter = '';
  root.classList.remove('has-window');
  document.removeEventListener('keydown', onKeydown);
  window.visualViewport?.removeEventListener('resize', fitScreen);
  window.visualViewport?.removeEventListener('scroll', fitScreen);
}

/** Behaviour of a modal window: the focus moves in, Tab stays inside, Esc closes the one on the top, the page behind does not scroll
 *  and the focus returns to the opener (or to the first shown element of `fallback`).
 *  `card` is the ref of the element with role="dialog" and tabindex="-1". The window is open while `isOpen()` or, without it, while the component lives. */
export function useDialog({ isOpen = () => true, card, close, focusInside, fallback = '' }) {
  let opener = isOpen() ? document.activeElement : null; // before a field inside takes the focus
  const me = { close, focusInside, keepInside, contains: (el) => !!card.value?.contains(el) };

  function keepInside(event) {
    if (!card.value) return;
    const controls = [...card.value.querySelectorAll(FOCUSABLE)].filter(isShown);
    const active = document.activeElement;
    const last = controls[controls.length - 1];
    const outside = !card.value.contains(active);
    if (event.shiftKey ? (outside || active === controls[0] || !controls.includes(active)) : (outside || active === last)) {
      event.preventDefault();
      (event.shiftKey ? last : controls[0])?.focus();
    }
  }

  async function show() {
    opener = opener || document.activeElement;
    if (!isShown(opener)) opener = returning;
    enter(me);
    await nextTick();
    if (!me.contains(document.activeElement)) focusInside();
  }

  async function hide() {
    if (!opened.includes(me)) return;
    leave(me);
    const from = opener;
    opener = null;
    returning = from;
    await nextTick();
    returning = null;
    const target = isShown(from) ? from : fallback ? [...document.querySelectorAll(fallback)].find(isShown) : null;
    const top = opened[opened.length - 1];
    if (!top || top.contains(target)) target?.focus({ preventScroll: true });
    else if (!top.contains(document.activeElement)) top.focusInside();
  }

  watch(isOpen, (open) => (open ? show() : hide()));
  onMounted(() => { if (isOpen()) show(); });
  onBeforeUnmount(hide);
}

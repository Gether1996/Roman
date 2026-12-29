const { watch, nextTick, onBeforeUnmount } = Vue;

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)';
const isShown = (el) => !!el && el.isConnected && el.getClientRects().length > 0;

/** Keyboard behaviour of a modal window: the focus moves in, Tab stays inside, Esc closes
 *  and the focus returns to the opener (or to the first shown element of `fallback`).
 *  `card` is the ref of the element with role="dialog" and tabindex="-1". */
export function useDialog({ isOpen, card, close, focusInside, fallback = '' }) {
  let opener = null;

  function onKeydown(event) {
    if (!card.value) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      const controls = [...card.value.querySelectorAll(FOCUSABLE)].filter(isShown);
      const active = document.activeElement;
      const last = controls[controls.length - 1];
      const outside = !card.value.contains(active);
      if (event.shiftKey ? (outside || active === controls[0] || !controls.includes(active)) : (outside || active === last)) {
        event.preventDefault();
        (event.shiftKey ? last : controls[0]).focus();
      }
    }
  }

  function stop() {
    document.removeEventListener('keydown', onKeydown);
  }

  watch(isOpen, async (open) => {
    if (open) {
      opener = document.activeElement;
      document.addEventListener('keydown', onKeydown);
      await nextTick();
      focusInside();
    } else {
      stop();
      await nextTick();
      const target = opener !== document.body && isShown(opener)
        ? opener
        : fallback && [...document.querySelectorAll(fallback)].find(isShown);
      target?.focus({ preventScroll: true });
      opener = null;
    }
  });
  onBeforeUnmount(stop);
}

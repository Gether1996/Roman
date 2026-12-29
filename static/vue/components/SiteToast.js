const { defineComponent, ref, watch } = Vue;

import { store } from '../store.js';

/** Shows store.notice right under the menu, or at the top when the menu has scrolled away.
 *  The status element stays in the page, screen readers announce only its changes. */
export const SiteToast = defineComponent({
  name: 'SiteToast',
  setup() {
    const top = ref(0);
    watch(() => store.notice, (message) => {
      if (!message) return;
      const menu = document.querySelector('.app-nav, .adm-topbar')?.getBoundingClientRect();
      top.value = Math.max(menu ? menu.bottom : 0, 0) + 10;
    });
    return { store, top };
  },
  template: `
    <div class="site-toast" role="status" :style="{ top: top + 'px' }">
      <transition name="toast">
        <p v-if="store.notice"><i class="fa-solid" :class="store.noticeFailed ? 'fa-circle-exclamation' : 'fa-circle-check'" aria-hidden="true"></i>{{ store.notice }}</p>
      </transition>
    </div>
  `,
});

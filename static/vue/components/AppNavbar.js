const { defineComponent, ref, computed, onMounted, onBeforeUnmount } = Vue;
const { useI18n } = VueI18n;

import { store, section, hasHomeSection } from '../store.js';
import { fetchJSON } from '../utils/api.js';
import { scrollToHomeSection } from '../utils/homeScroll.js';

export const AppNavbar = defineComponent({
  name: 'AppNavbar',
  setup() {
    const { t, locale } = useI18n();
    const router = VueRouter.useRouter();
    const route = VueRouter.useRoute();
    const menuOpen = ref(false);
    const userMenuOpen = ref(false);
    const switchingLanguage = ref(false);
    const menuButton = ref(null);
    const accountButton = ref(null);

    const isHome = computed(() => route.path === '/');
    const contact = computed(() => section('contact'));
    const isBooking = computed(() => route.path === '/reservation/');
    const sectionLinks = computed(() => [
      { id: 'techniques', label: t('nav.techniques') },
      { id: 'pricing', label: t('nav.pricing') },
      { id: 'gallery', label: t('nav.gallery') },
      { id: 'reviews', label: t('nav.reviews') },
      { id: 'contact', label: t('nav.contact') },
    ].filter((link) => hasHomeSection(link.id)));

    async function switchLanguage(language) {
      if (switchingLanguage.value) return;
      switchingLanguage.value = true;
      try {
        await fetchJSON(`/switch_language/${language}/`, { method: 'POST' });
        store.language = language;
        locale.value = language;
        document.documentElement.lang = language;
      } catch (error) {
        window.Swal.fire({ icon: 'error', title: t('nav.languageFailed'), confirmButtonText: t('common.close'), confirmButtonColor: '#0f7e7a' });
      } finally {
        switchingLanguage.value = false;
      }
    }

    function openAuth(mode) {
      store.openAuth(mode);
      menuOpen.value = false;
      userMenuOpen.value = false;
    }

    async function goToSection(sectionId) {
      menuOpen.value = false;

      if (route.path !== '/') await router.push('/');
      await scrollToHomeSection(sectionId);
    }

    function goToPath(path) {
      menuOpen.value = false;
      userMenuOpen.value = false;
      router.push(path);
    }

    function toggleUserMenu() {
      userMenuOpen.value = !userMenuOpen.value;
    }

    function closeMenus() {
      menuOpen.value = false;
      userMenuOpen.value = false;
    }

    /** Esc closes the innermost open menu and returns the focus to its button. */
    function onKeydown(event) {
      if (event.key !== 'Escape') return;
      if (userMenuOpen.value) {
        userMenuOpen.value = false;
        accountButton.value?.focus();
      } else if (menuOpen.value) {
        menuOpen.value = false;
        menuButton.value?.focus();
      }
    }

    onMounted(() => document.addEventListener('keydown', onKeydown));
    onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown));

    function handleBrandClick() {
      if (isHome.value) {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else {
        goToPath('/');
      }
    }

    async function confirmLogout() {
      const result = await window.Swal.fire({
        title: t('auth.confirmLogout'),
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: t('nav.logout'),
        cancelButtonText: t('common.cancel'),
        confirmButtonColor: '#0f7e7a',
      });

      if (result.isConfirmed) {
        window.location.href = '/logout/';
      }
    }

    return {
      store,
      contact,
      sectionLinks,
      isHome,
      isBooking,
      switchingLanguage,
      menuButton,
      accountButton,
      handleBrandClick,
      menuOpen,
      userMenuOpen,
      openAuth,
      switchLanguage,
      goToSection,
      goToPath,
      confirmLogout,
      toggleUserMenu,
      closeMenus,
      t,
    };
  },
  template: `
    <header class="app-nav-wrap">
      <nav class="app-nav container-shell">
        <button class="brand-button" @click="handleBrandClick">
          <img src="/static/images/mandala.png" alt="Masáže Vlčince" class="brand-logo" />
        </button>

        <button v-if="!isBooking" class="btn btn-primary-strong nav-reserve-compact" @click="goToPath('/reservation/')">{{ t('nav.reserve') }}</button>

        <button ref="menuButton" class="menu-button" @click="menuOpen = !menuOpen" :aria-label="menuOpen ? t('nav.closeMenu') : t('nav.openMenu')"
                :aria-expanded="menuOpen" aria-controls="nav-panel">
          <i class="fa-solid fa-lg" :class="menuOpen ? 'fa-xmark' : 'fa-bars'"></i>
        </button>

        <div id="nav-panel" class="nav-panel" :class="{ open: menuOpen }">
          <div class="nav-links">
            <button v-for="link in sectionLinks" :key="link.id" class="nav-link-button" @click="goToSection(link.id)">{{ link.label }}</button>
          </div>

          <div class="nav-actions">
            <button class="btn btn-primary-strong nav-reserve-button" @click="goToPath('/reservation/')">
              <i class="fa-solid fa-calendar-check"></i>
              <span>{{ t('nav.reserve') }}</span>
            </button>

            <div class="nav-quick-row">
              <a v-if="contact.instagram" :href="contact.instagram" target="_blank" rel="noopener" class="social-pill" aria-label="Instagram">
                <i class="fa-brands fa-instagram"></i>
              </a>
              <a v-if="contact.facebook" :href="contact.facebook" target="_blank" rel="noopener" class="social-pill" aria-label="Facebook">
                <i class="fa-brands fa-facebook-f"></i>
              </a>

              <button class="lang-pill" @click="switchLanguage(store.language === 'sk' ? 'en' : 'sk')" :disabled="switchingLanguage"
                      :aria-label="store.language.toUpperCase() + ' – ' + t('nav.language')" :title="t('nav.language')">
                <img :src="store.language === 'sk' ? '/static/images/slovakia.png' : '/static/images/united-kingdom.png'" alt="" />
                <span>{{ store.language.toUpperCase() }}</span>
              </button>
            </div>

            <div class="user-menu-wrapper">
              <button ref="accountButton" class="user-menu-trigger nav-account-trigger" @click="toggleUserMenu()" :aria-expanded="userMenuOpen"
                      :aria-label="store.isAuthenticated && store.user.name ? store.user.name + ' – ' + t('nav.account') : t('nav.account')">
                <i class="fa-solid fa-user-circle"></i>
                <span class="nav-account-label">{{ store.isAuthenticated ? (store.user.name || t('nav.account')) : t('nav.account') }}</span>
                <i class="fa-solid fa-chevron-down" :class="{ rotated: userMenuOpen }"></i>
              </button>
              <div class="user-menu-dropdown" v-if="userMenuOpen" @click.stop>
                <template v-if="store.isAuthenticated">
                  <div class="user-menu-header">
                    <strong>{{ store.user.name }} {{ store.user.surname }}</strong>
                    <span>{{ store.user.email }}</span>
                  </div>
                  <div class="user-menu-divider"></div>
                  <button v-if="!store.isSuperuser" class="user-menu-item" @click="goToPath('/profile/')">
                    <i class="fa-solid fa-user"></i>
                    <span>{{ t('nav.profile') }}</span>
                  </button>
                  <template v-if="store.isSuperuser">
                    <button class="user-menu-item" @click="goToPath('/all_reservations/')">
                      <i class="fa-solid fa-list"></i>
                      <span>{{ t('nav.reservations') }}</span>
                    </button>
                    <button class="user-menu-item" @click="goToPath('/calendar_view_admin/')">
                      <i class="fa-solid fa-calendar"></i>
                      <span>{{ t('nav.calendar') }}</span>
                    </button>
                    <button class="user-menu-item" @click="goToPath('/settings_view/')">
                      <i class="fa-solid fa-cog"></i>
                      <span>{{ t('nav.settings') }}</span>
                    </button>
                    <div class="user-menu-divider"></div>
                    <a class="user-menu-item" href="/sprava" title="Texty, ceny, fotky, banner a ďalšie nastavenia webu">
                      <i class="fa-solid fa-pen-to-square"></i>
                      <span>{{ store.language === 'en' ? 'Website administration' : 'Správa webu' }}</span>
                    </a>
                  </template>
                  <div class="user-menu-divider"></div>
                  <button class="user-menu-item danger" @click="confirmLogout()">
                    <i class="fa-solid fa-right-from-bracket"></i>
                    <span>{{ t('nav.logout') }}</span>
                  </button>
                </template>
                <template v-else>
                  <button class="user-menu-item" @click="openAuth('login')">
                    <i class="fa-solid fa-right-to-bracket"></i>
                    <span>{{ t('nav.login') }}</span>
                  </button>
                  <button class="user-menu-item" @click="openAuth('register')">
                    <i class="fa-solid fa-user-plus"></i>
                    <span>{{ t('nav.register') }}</span>
                  </button>
                </template>
              </div>
            </div>
          </div>
        </div>
      </nav>

      <div class="nav-backdrop" :class="{ dimmed: menuOpen }" v-if="menuOpen || userMenuOpen" @click="closeMenus()"></div>
    </header>
  `,
});

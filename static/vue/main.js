const { createApp, defineComponent, h, computed, watch } = Vue;

import { store, tr } from './store.js';
import { loadStyle } from './utils/assets.js';
import { messages } from './messages.js';
import { AppNavbar } from './components/AppNavbar.js';
import { AuthModal } from './components/AuthModal.js';
import { SiteFooter } from './components/SiteFooter.js';
import { CookieBanner } from './components/CookieBanner.js';
import { SiteToast } from './components/SiteToast.js';
import { AskWindows } from './components/AskWindows.js';
import { closeQuestions } from './utils/ask.js';
import { HomeView } from './views/HomeView.js';
import { ReservationView } from './views/ReservationView.js';
import { ProfileView } from './views/ProfileView.js';
import { LegalView } from './views/LegalView.js';
import { NewPasswordView } from './views/NewPasswordView.js';
// Everyday admin pages (simple, inside the normal website layout)
import { AllReservationsView } from './views/AllReservationsView.js';
import { CalendarAdminView } from './views/CalendarAdminView.js';

const i18n = VueI18n.createI18n({
  legacy: false,
  locale: 'sk',
  fallbackLocale: 'sk',
  messages: JSON.parse(JSON.stringify(messages)),
});

/** Apply label overrides edited in the admin panel (Texty a preklady). */
function applyTextOverrides(texts) {
  for (const lang of ['sk', 'en']) {
    const merged = JSON.parse(JSON.stringify(messages[lang]));
    const overrides = (texts && texts[lang]) || {};
    for (const [path, value] of Object.entries(overrides)) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const parts = path.split('.');
      let node = merged;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (typeof node[parts[i]] !== 'object' || node[parts[i]] === null) break;
        node = node[parts[i]];
      }
      const last = parts[parts.length - 1];
      if (node && Object.prototype.hasOwnProperty.call(node, last)) {
        node[last] = value.replace(/[{}@|$]/g, '');
      }
    }
    i18n.global.setLocaleMessage(lang, merged);
  }
}

const ADMIN_STYLES = ['admin', 'admin-catalog', 'admin-content', 'admin-controls'];

// Admin panel views and styles are loaded lazily – regular visitors never download them.
const admin = (file, name) => () => import(`./admin/views/${file}.js`).then((m) => m[name]);
const AdminLayout = () => Promise.all([import('./admin/AdminLayout.js'), ...ADMIN_STYLES.map(loadStyle)]).then(([m]) => m.AdminLayout);

const routes = [
  { path: '/', component: HomeView, meta: { title: null } },
  { path: '/reservation/', component: ReservationView, meta: { title: 'titles.reservation' } },
  { path: '/profile/', component: ProfileView, meta: { title: 'titles.profile' } },
  { path: '/nove-heslo/', component: NewPasswordView, meta: { title: 'titles.newPassword' } },
  { path: '/obchodne-podmienky/', component: LegalView, props: { page: 'terms' }, meta: { title: 'titles.terms' } },
  { path: '/ochrana-osobnych-udajov/', component: LegalView, props: { page: 'privacy' }, meta: { title: 'titles.privacy' } },
  { path: '/cookies/', component: LegalView, props: { page: 'cookies' }, meta: { title: 'titles.cookies' } },
  // Everyday admin pages (as before). The full web administration lives separately under /sprava.
  { path: '/all_reservations/', component: AllReservationsView, meta: { title: 'titles.reservations' } },
  { path: '/calendar_view_admin/', component: CalendarAdminView, meta: { title: 'titles.calendar' } },
  { path: '/settings_view/', component: () => import('./views/SettingsView.js').then((m) => m.SettingsView), meta: { title: 'titles.settings' } },
  {
    path: '/sprava',
    component: AdminLayout,
    meta: { admin: true },
    children: [
      { path: '', component: admin('DashboardView', 'DashboardView'), meta: { admin: true, title: 'Nástenka' } },
      { path: 'rezervacie', component: admin('ReservationsView', 'ReservationsView'), meta: { admin: true, title: 'Rezervácie' } },
      { path: 'rezervacie/nova', component: admin('ReservationsView', 'ReservationsView'), meta: { admin: true, title: 'Nová rezervácia' } },
      { path: 'rezervacie/:id', component: admin('ReservationsView', 'ReservationsView'), meta: { admin: true, title: 'Rezervácia' } },
      { path: 'kalendar', component: admin('CalendarView', 'CalendarView'), meta: { admin: true, title: 'Kalendár' } },
      { path: 'rozvrh', component: admin('ScheduleView', 'ScheduleView'), meta: { admin: true, title: 'Rozvrh a voľno' } },
      { path: 'sluzby', component: admin('ServicesView', 'ServicesView'), meta: { admin: true, title: 'Služby a cenník' } },
      { path: 'terapeuti', component: admin('TherapistsView', 'TherapistsView'), meta: { admin: true, title: 'Terapeuti' } },
      { path: 'uvod', component: admin('HomepageView', 'HomepageView'), meta: { admin: true, title: 'Úvodná stránka' } },
      { path: 'banner', component: admin('BannerView', 'BannerView'), meta: { admin: true, title: 'Banner a akcie' } },
      { path: 'techniky', component: admin('TechniquesView', 'TechniquesView'), meta: { admin: true, title: 'Techniky' } },
      { path: 'galeria', component: admin('MediaView', 'MediaView'), meta: { admin: true, title: 'Galéria a poukážky' } },
      { path: 'kontakt', component: admin('ContactView', 'ContactView'), meta: { admin: true, title: 'Kontakt a firma' } },
      { path: 'pravne', component: admin('LegalAdminView', 'LegalAdminView'), meta: { admin: true, title: 'Podmienky a GDPR' } },
      { path: 'texty', component: admin('TextsView', 'TextsView'), meta: { admin: true, title: 'Texty a preklady' } },
      { path: 'hodnotenia', component: admin('ReviewsView', 'ReviewsView'), meta: { admin: true, title: 'Hodnotenia' } },
      { path: 'klienti', component: admin('ClientsView', 'ClientsView'), meta: { admin: true, title: 'Klienti a účty' } },
      { path: 'nastavenia', component: admin('SettingsAdminView', 'SettingsAdminView'), meta: { admin: true, title: 'Nastavenia' } },
      { path: 'historia', component: admin('HistoryView', 'HistoryView'), meta: { admin: true, title: 'História zmien' } },
      { path: ':pathMatch(.*)*', redirect: '/sprava' },
    ],
  },
  { path: '/:pathMatch(.*)*', component: HomeView, meta: { title: null } },
];

const router = VueRouter.createRouter({
  history: VueRouter.createWebHistory(),
  routes,
  scrollBehavior(to, from, saved) {
    // Steps of the booking (?krok=2) always start at their top, see ReservationView.
    if (to.path === from.path && to.path === '/reservation/') return undefined;
    if (saved) return saved;
    if (to.path !== from.path) return { top: 0 };
    return undefined;
  },
});

function updateTitle(route) {
  const general = store.content?.general || {};
  const siteName = general.site_name || 'Masáže Vlčince';
  const title = route.meta?.title;
  if (route.meta?.admin) {
    document.title = `${title || 'Administrácia'} · Správa webu`;
  } else if (title) {
    document.title = `${i18n.global.t(title)} · ${siteName}`;
  } else {
    document.title = tr(general.seo_title) || siteName;
  }
}

// Until the content is loaded the title from the server stays, it is already in the right language.
let isReady = false;
router.afterEach((to) => { if (isReady) updateTitle(to); });

const AppRoot = defineComponent({
  name: 'AppRoot',
  components: { AppNavbar, AuthModal, SiteFooter, CookieBanner, SiteToast, AskWindows },
  setup() {
    const route = VueRouter.useRoute();
    const isAdmin = computed(() => route.path.startsWith('/sprava'));
    watch(() => store.content?.texts, (texts) => applyTextOverrides(texts), { deep: true });
    // Everything on the screen follows store.language; the administration is Slovak whatever the visitor has chosen
    watch(() => [store.language, isAdmin.value], ([language, admin]) => {
      i18n.global.locale.value = language;
      document.documentElement.lang = admin ? 'sk' : language;
      updateTitle(route);
    }, { immediate: true });
    watch(() => route.path, closeQuestions);
    return { isAdmin };
  },
  template: `
    <template v-if="isAdmin">
      <router-view />
      <site-toast />
      <ask-windows />
    </template>
    <div v-else class="app-shell">
      <app-navbar />
      <main class="app-main">
        <router-view />
      </main>
      <site-footer />
      <auth-modal />
      <cookie-banner />
      <site-toast />
      <ask-windows />
    </div>
  `,
});

const app = createApp({
  render: () => h(AppRoot),
});

// Blocks lower on the page fade in half a screen before they are reached. Without IntersectionObserver
// or when the visitor asks for less motion they are never hidden. Not for the first screen.
const revealObserver = 'IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ? new IntersectionObserver((entries) => {
    entries.filter((entry) => entry.isIntersecting).forEach(({ target }) => {
      target.classList.add('reveal-visible');
      revealObserver.unobserve(target);
    });
  }, { rootMargin: '50% 0px', threshold: 0 })
  : null;

app.directive('reveal', {
  mounted(el) {
    if (!revealObserver) return;
    el.classList.add('reveal-block');
    revealObserver.observe(el);
  },
  unmounted(el) {
    revealObserver?.unobserve(el);
  },
});

// A page whose files did not come: the visitor stays where he is with everything he has filled in, another click tries again.
router.onError(() => {
  if (isReady) store.notify(i18n.global.t('common.pageFailed', {}, { locale: router.currentRoute.value.path.startsWith('/sprava') ? 'sk' : store.language }), true);
});

app.use(i18n);
app.use(router); // opens the first page, its files may still be on their way

// Until everything is here, the loading state or the message from vue_app.html is on the screen (siteBoot).
const boot = window.siteBoot;
let request = null;

function start() {
  request?.abort(); // a stuck request would hold the new one back
  request = new AbortController();
  Promise.all([store.bootstrap(request), router.isReady()]).then(show, (error) => {
    if (error?.name !== 'AbortError') boot.fail();
  });
}

function show() {
  if (isReady) return;
  applyTextOverrides(store.content?.texts);
  isReady = true;
  boot.done();
  app.mount('#app');
}

boot.retry = () => { boot.wait(); start(); }; // the first 10 s already run
router.isReady().catch(() => { boot.retry = () => window.location.reload(); });
start();

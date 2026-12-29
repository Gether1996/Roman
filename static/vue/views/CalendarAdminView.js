const { defineComponent, reactive, ref, onMounted, onBeforeUnmount, nextTick, watch } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON } from '../utils/api.js';
import { store } from '../store.js';
import { loadFullCalendar } from '../utils/assets.js';
import { askCancelMessage, tellRefused, tellResult } from '../utils/approval.js';
import { calendarLocale, eventContent, foldMorning, isPhoneCalendar, localISO, readCalendar, shortTitle, whenParts } from '../utils/calendar.js';
import { longDate, plainDate, shortDate } from '../utils/dates.js';
import { escapeHtml, phoneHref } from '../utils/formatters.js';
import { LoadFailed } from '../components/LoadFailed.js';

// The same colours the server gives to the events (Reservation.get_color)
const COLORS = { Roman: '#0f7e7a', Evka: '#db2777' };

export const CalendarAdminView = defineComponent({
  name: 'CalendarAdminView',
  components: { LoadFailed },
  setup() {
    const { t, locale } = useI18n();
    const router = VueRouter.useRouter();
    const calendarRoot = ref(null);
    const loading = ref(true);
    const failed = ref(false);
    let calendar = null;
    const phone = ref(isPhoneCalendar());
    const bar = reactive({ title: '', onToday: true }); // our own buttons, on a phone only
    const colours = ref(false);
    const hint = reactive({ empty: false, next: '', folded: false, older: null });
    let firstDay = ''; // older reservations are not here
    let wholeDay = false; // the free morning was unfolded
    let wideView = 'timeGridWeek'; // the view to return to when a phone or tablet is turned back

    const wideToolbar = { left: 'prev,next today', center: 'title', right: 'timeGridDay,timeGridWeek,dayGridMonth' };

    /** A phone: our buttons in one row and as long as the day is, without a second scrollbar inside the page. */
    const sizeOptions = () => (phone.value
      ? { headerToolbar: false, dayHeaders: false, slotDuration: '01:00:00', height: 'auto', expandRows: false, eventMinHeight: 34 }
      : { headerToolbar: wideToolbar, dayHeaders: true, slotDuration: '00:30:00', height: 'max(30rem, calc(100vh - 22rem))', expandRows: true, eventMinHeight: 28 });

    /** Morning reservations must not stay hidden above the visible part. */
    function scrollToFirstReservation() {
      if (!calendar || !calendar.view.type.startsWith('timeGrid')) return;
      const { activeStart, activeEnd } = calendar.view;
      const hours = calendar.getEvents()
        .filter((event) => event.start >= activeStart && event.start < activeEnd)
        .map((event) => event.start.getHours());
      calendar.scrollToTime({ hours: hours.length ? Math.min(...hours) : 8 });
    }

    function readDay() {
      if (!calendar) return;
      const now = localISO(new Date());
      const state = readCalendar(calendar, now);
      bar.title = shortTitle(calendar.view, locale.value);
      bar.onToday = localISO(calendar.view.currentStart) <= now && now < localISO(calendar.view.currentEnd);
      hint.folded = foldMorning(calendar, state, phone.value && !wholeDay);
      const [from, to] = [calendar.view.currentStart, calendar.view.currentEnd].map((date) => localISO(date).slice(0, 10));
      hint.older = from < firstDay ? { path: '/all_reservations/', query: calendar.view.type === 'timeGridDay' ? { date: from } : { when: 'past' } } : null;
      hint.empty = state.empty && !(hint.older && to <= firstDay);
      hint.next = state.next;
    }

    function move(step) {
      wholeDay = false;
      calendar[step]();
    }

    function showMorning() {
      wholeDay = true;
      readDay();
    }

    function openNext() {
      wholeDay = false;
      calendar.gotoDate(hint.next.slice(0, 10));
    }

    const olderLabel = () => t('admin.olderNotHere', { day: plainDate(firstDay, locale.value) });
    const nextLabel = () => t('admin.nextReservation', whenParts(hint.next, locale.value));

    async function reloadEvents() {
      let data;
      try {
        data = await fetchJSON('/api/admin-calendar/');
      } catch (error) { // the calendar would show what is not true any more
        calendar?.destroy();
        calendar = null;
        failed.value = true;
        store.checkAccess(error);
        return;
      }
      if (!calendar) return;
      calendar.getEventSources().forEach((source) => source.remove());
      calendar.addEventSource(data.events || []);
    }

    async function showReservation(event) {
      const { phone: phoneNumber, email, worker, active } = event.extendedProps;
      const pending = active !== 'True';
      const past = localISO(event.end) <= localISO(new Date()); // nothing to approve or cancel any more
      const day = longDate(event.startStr.slice(0, 10), locale.value);
      const row = (icon, html) => `<li><i class="fa-solid ${icon}" aria-hidden="true"></i><span>${html}</span></li>`;
      const describe = `${event.title}, ${day} ${event.startStr.slice(11, 16)} – ${event.endStr.slice(11, 16)}`;
      const link = (to, key) => `<a href="${to}" data-to>${t(key)}</a>`;
      const result = await window.Swal.fire({
        titleText: event.title,
        html: `<ul class="cal-detail">${[
          row('fa-clock', `${day}<br><strong>${event.startStr.slice(11, 16)} – ${event.endStr.slice(11, 16)}</strong>`),
          row('fa-user', escapeHtml(worker)),
          phoneNumber ? row('fa-phone', `<a href="${phoneHref(phoneNumber)}">${escapeHtml(phoneNumber)}</a>`) : '',
          email ? row('fa-envelope', `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`) : '',
          row(past ? 'fa-arrow-right' : 'fa-pen', link(`/sprava/rezervacie/${Number(event.id)}`, past ? 'admin.openDetail' : 'admin.editReservation')),
          past || !pending ? row('fa-calendar-plus', link(`/sprava/rezervacie/nova?po=${Number(event.id)}`, 'admin.nextTerm')) : '',
        ].join('')}</ul><span class="res-status-badge ${pending ? 'status-pending' : 'status-ok'}">${t(pending ? 'admin.pending' : 'admin.approved')}</span>${past ? ` <span class="res-status-badge status-past">${t('admin.over')}</span>` : ''}`,
        showConfirmButton: pending && !past,
        confirmButtonText: t('admin.approve'),
        confirmButtonColor: '#0f7e7a',
        showDenyButton: !past,
        denyButtonText: t('profile.cancelReservation'),
        denyButtonColor: '#b45309',
        showCancelButton: true,
        cancelButtonText: t('common.close'),
        cancelButtonColor: '#5b686c',
        didOpen: (popup) => popup.querySelectorAll('[data-to]').forEach((anchor) => anchor.addEventListener('click', (click) => {
          click.preventDefault();
          window.Swal.close();
          router.push(anchor.getAttribute('href'));
        })),
      });

      const contact = { phone: phoneNumber, email };
      try {
        if (result.isConfirmed) {
          const response = await fetchJSON('/approve_reservation/', { method: 'POST', body: JSON.stringify({ id: event.id }) });
          await tellResult(t, 'approved', response, contact);
        } else if (result.isDenied) {
          const note = await askCancelMessage(t, describe, email);
          if (note === null) return;
          const response = await fetchJSON('/deactivate_reservation_by_admin/', { method: 'DELETE', body: JSON.stringify({ id: event.id, note }) });
          await tellResult(t, 'cancelled', response, contact);
        } else {
          return;
        }
      } catch (error) {
        await tellRefused(t, error);
      }
      await reloadEvents();
    }

    async function loadCalendar() {
      if (!store.isSuperuser) {
        loading.value = false;
        return;
      }

      loading.value = true;
      let data;
      try {
        [data] = await Promise.all([fetchJSON('/api/admin-calendar/'), loadFullCalendar()]);
      } catch (error) {
        failed.value = true;
        store.checkAccess(error);
        return;
      } finally {
        loading.value = false;
      }
      failed.value = false;
      firstDay = data.first_day;

      // C2 FIX: Wait for Vue to flush DOM before calendarRoot.value is available
      await nextTick();
      if (!calendarRoot.value) return; // the admin has left meanwhile

      calendar = new window.FullCalendar.Calendar(calendarRoot.value, {
        initialView: phone.value ? 'timeGridDay' : 'timeGridWeek',
        ...sizeOptions(),
        slotMinTime: '07:00',
        slotMaxTime: '22:00',
        slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
        slotLabelInterval: '01:00',
        allDaySlot: false,
        firstDay: 1,
        nowIndicator: true,
        scrollTime: '08:00:00',
        scrollTimeReset: false,
        // Only after the new view is drawn, it would start at scrollTime again.
        datesSet: () => setTimeout(() => {
          readDay();
          if (!phone.value) scrollToFirstReservation();
        }),
        eventsSet: () => setTimeout(readDay),
        eventInteractive: true,
        slotEventOverlap: false,
        eventOverlap: false,
        locale: calendarLocale(locale.value),
        dayHeaderContent: (arg) => (arg.view.type === 'timeGridWeek' ? shortDate(localISO(arg.date).slice(0, 10), locale.value) : arg.text),
        events: data.events || [],
        eventContent(arg) {
          const { worker, active } = arg.event.extendedProps;
          return eventContent(arg, worker, active !== 'True', COLORS[worker]);
        },
        windowResize() {
          if (isPhoneCalendar() === phone.value) return;
          phone.value = !phone.value;
          if (phone.value) wideView = calendar.view.type;
          Object.entries(sizeOptions()).forEach(([option, value]) => calendar.setOption(option, value));
          calendar.changeView(phone.value ? 'timeGridDay' : wideView);
        },
        eventClick: (info) => showReservation(info.event),
      });

      calendar.render();
    }

    watch(locale, (language) => {
      calendar?.setOption('locale', calendarLocale(language));
      readDay();
    });
    onMounted(loadCalendar);
    onBeforeUnmount(() => {
      if (calendar) {
        calendar.destroy();
        calendar = null;
      }
    });

    return {
      store,
      calendarRoot,
      loading,
      failed,
      loadCalendar,
      phone,
      bar,
      colours,
      hint,
      move,
      showMorning,
      openNext,
      nextLabel,
      olderLabel,
      t,
    };
  },
  template: `
    <section class="page-section container-shell">
      <div class="section-header admin-header cal-header">
        <span class="section-kicker">Admin</span>
        <h1>{{ t('admin.calendarTitle') }}</h1>
        <button v-if="phone && store.isSuperuser && !loading && !failed" type="button" class="cal-bar-button" :aria-expanded="colours" aria-controls="cal-colours" @click="colours = !colours">{{ t('admin.colours') }}</button>
      </div>

      <div v-if="!store.isSuperuser" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <router-link class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <load-failed v-else-if="failed" :busy="loading" @retry="loadCalendar" />
      <div v-else-if="loading" class="glass-panel centered-copy" role="status">{{ t('common.loading') }}</div>

      <div v-else>
        <div v-if="phone" class="cal-bar">
          <button type="button" class="cal-bar-button" :aria-label="t('admin.prev')" @click="move('prev')"><i class="fa-solid fa-chevron-left" aria-hidden="true"></i></button>
          <strong aria-live="polite">{{ bar.title }}</strong>
          <button type="button" class="cal-bar-button" :aria-label="t('admin.next')" @click="move('next')"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i></button>
          <button v-if="!bar.onToday" type="button" class="cal-bar-button" @click="move('today')">{{ t('admin.today') }}</button>
        </div>
        <div v-show="!phone || colours" id="cal-colours" class="cal-legend">
          <span><i class="cal-dot" style="background:#0f7e7a"></i>Roman</span>
          <span><i class="cal-dot" style="background:#db2777"></i>Evka</span>
          <span><i class="cal-dot is-waiting"></i>{{ t('admin.waitingStripe') }}</span>
        </div>
        <div v-if="hint.older" class="cal-next">
          <span>{{ olderLabel() }}</span>
          <router-link class="booking-link" :to="hint.older">{{ t('admin.olderOpen') }}</router-link>
        </div>
        <div v-if="hint.empty" class="cal-next">
          <span>{{ t('admin.nothingHere') }}</span>
          <button v-if="hint.next" type="button" class="booking-link" @click="openNext">{{ nextLabel() }}</button>
          <span v-else>{{ t('admin.noNextReservation') }}</span>
        </div>
        <button v-if="hint.folded" type="button" class="cal-morning" @click="showMorning"><i class="fa-solid fa-chevron-up" aria-hidden="true"></i> {{ t('admin.fromMorning') }}</button>
        <div class="glass-panel calendar-shell calendar-shell-admin">
          <div ref="calendarRoot"></div>
        </div>
      </div>
    </section>
  `,
});

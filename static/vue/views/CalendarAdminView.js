const { defineComponent, ref, onMounted, onBeforeUnmount, nextTick } = Vue;
const { useI18n } = VueI18n;

import { fetchJSON, localizedBackendMessage } from '../utils/api.js';
import { store } from '../store.js';
import { loadFullCalendar } from '../utils/assets.js';
import { tellApproved } from '../utils/approval.js';
import { escapeHtml, phoneHref } from '../utils/formatters.js';

export const CalendarAdminView = defineComponent({
  name: 'CalendarAdminView',
  setup() {
    const { t, locale } = useI18n();
    const calendarRoot = ref(null);
    const loading = ref(true);
    const failed = ref(false);
    let calendar = null;
    let mobile = isMobileCalendar();
    let wideView = 'timeGridWeek'; // the view to return to when a phone or tablet is turned back

    function isMobileCalendar() {
      return window.innerWidth < 720;
    }

    function getHeaderToolbar() {
      if (isMobileCalendar()) {
        return {
          left: 'prev,next',
          center: 'title',
          right: 'today',
        };
      }

      return {
        left: 'prev,next today',
        center: 'title',
        right: 'timeGridDay,timeGridWeek,dayGridMonth',
      };
    }

    function getSlotDuration() {
      return isMobileCalendar() ? '01:00:00' : '00:30:00';
    }

    function getHeight() {
      return isMobileCalendar() ? 'max(26rem, calc(100vh - 14rem))' : 'max(30rem, calc(100vh - 22rem))';
    }

    function getEventMinHeight() {
      return isMobileCalendar() ? 54 : 28;
    }

    function getEventShortHeight() {
      return isMobileCalendar() ? 48 : 0;
    }

    /** Morning reservations must not stay hidden above the visible part. */
    function scrollToFirstReservation() {
      if (!calendar || !calendar.view.type.startsWith('timeGrid')) return;
      const { activeStart, activeEnd } = calendar.view;
      const hours = calendar.getEvents()
        .filter((event) => event.start >= activeStart && event.start < activeEnd)
        .map((event) => event.start.getHours());
      calendar.scrollToTime({ hours: hours.length ? Math.min(...hours) : 8 });
    }

    async function reloadEvents() {
      const data = await fetchJSON('/api/admin-calendar/');
      calendar.getEventSources().forEach((source) => source.remove());
      calendar.addEventSource(data.events || []);
    }

    async function showReservation(event) {
      const { phone, email, worker, active } = event.extendedProps;
      const pending = active !== 'True';
      const day = event.start.toLocaleDateString(locale.value, { weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric' });
      const row = (icon, html) => `<li><i class="fa-solid ${icon}" aria-hidden="true"></i><span>${html}</span></li>`;
      const result = await window.Swal.fire({
        titleText: event.title,
        html: `<ul class="cal-detail">${[
          row('fa-clock', `${day}<br><strong>${event.startStr.slice(11, 16)} – ${event.endStr.slice(11, 16)}</strong>`),
          row('fa-user', escapeHtml(worker)),
          phone ? row('fa-phone', `<a href="${phoneHref(phone)}">${escapeHtml(phone)}</a>`) : '',
          email ? row('fa-envelope', `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`) : '',
        ].join('')}</ul><span class="res-status-badge ${pending ? 'status-pending' : 'status-ok'}">${t(pending ? 'admin.pending' : 'admin.approved')}</span>`,
        showConfirmButton: pending,
        confirmButtonText: t('admin.approve'),
        confirmButtonColor: '#0f7e7a',
        showCancelButton: true,
        cancelButtonText: t('common.close'),
        cancelButtonColor: '#5b686c',
      });
      if (!result.isConfirmed) return;

      try {
        const response = await fetchJSON('/approve_reservation/', { method: 'POST', body: JSON.stringify({ id: event.id }) });
        await tellApproved(t, response, { phone, email });
      } catch (error) {
        await window.Swal.fire({
          icon: 'error',
          title: localizedBackendMessage(error.data, store.language, t('reservation.failed')),
          confirmButtonColor: '#0f7e7a',
        });
      }
      await reloadEvents();
    }

    async function loadCalendar() {
      if (!store.isSuperuser) {
        loading.value = false;
        return;
      }

      failed.value = false;
      loading.value = true;
      let data;
      try {
        [data] = await Promise.all([fetchJSON('/api/admin-calendar/'), loadFullCalendar()]);
      } catch (error) {
        failed.value = true;
        return;
      } finally {
        loading.value = false;
      }

      // C2 FIX: Wait for Vue to flush DOM before calendarRoot.value is available
      await nextTick();
      if (!calendarRoot.value) return; // the admin has left meanwhile

      calendar = new window.FullCalendar.Calendar(calendarRoot.value, {
        initialView: isMobileCalendar() ? 'timeGridDay' : 'timeGridWeek',
        headerToolbar: getHeaderToolbar(),
        slotDuration: getSlotDuration(),
        slotMinTime: '07:00',
        slotMaxTime: '22:00',
        slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
        slotLabelInterval: '01:00',
        allDaySlot: false,
        firstDay: 1,
        expandRows: !isMobileCalendar(),
        nowIndicator: true,
        height: getHeight(),
        scrollTime: '08:00:00',
        scrollTimeReset: false,
        // Only after the new view is drawn, it would start at scrollTime again.
        datesSet: () => setTimeout(scrollToFirstReservation),
        eventInteractive: true,
        eventMinHeight: getEventMinHeight(),
        eventShortHeight: getEventShortHeight(),
        slotEventOverlap: false,
        eventOverlap: false,
        locale: locale.value,
        events: data.events || [],
        eventContent(arg) {
          if (arg.view.type === 'dayGridMonth') {
            return undefined;
          }

          const wrapper = document.createElement('div');
          wrapper.className = `fc-admin-event${mobile ? ' is-mobile' : ''}`;

          const title = document.createElement('strong');
          title.textContent = arg.event.title;
          wrapper.appendChild(title);

          const time = document.createElement('span');
          time.className = 'fc-admin-event-time';
          time.textContent = arg.timeText;
          wrapper.appendChild(time);

          return { domNodes: [wrapper] };
        },
        windowResize() {
          if (isMobileCalendar() === mobile) return;
          mobile = !mobile;
          if (mobile) wideView = calendar.view.type;
          calendar.setOption('headerToolbar', getHeaderToolbar());
          calendar.setOption('slotDuration', getSlotDuration());
          calendar.setOption('height', getHeight());
          calendar.setOption('expandRows', !mobile);
          calendar.setOption('eventMinHeight', getEventMinHeight());
          calendar.setOption('eventShortHeight', getEventShortHeight());
          calendar.changeView(mobile ? 'timeGridDay' : wideView);
        },
        eventClick: (info) => showReservation(info.event),
      });

      calendar.render();
    }

    onMounted(loadCalendar);
    onBeforeUnmount(() => {
      if (calendar) {
        calendar.destroy();
      }
    });

    return {
      store,
      calendarRoot,
      loading,
      failed,
      loadCalendar,
      t,
    };
  },
  template: `
    <section class="page-section container-shell">
      <div class="section-header">
        <span class="section-kicker">Admin</span>
        <h1>{{ t('admin.calendarTitle') }}</h1>
      </div>

      <div v-if="!store.isSuperuser" class="glass-panel centered-copy">
        <p>{{ t('common.unauthorized') }}</p>
        <router-link class="btn btn-primary-strong" to="/">{{ t('common.backHome') }}</router-link>
      </div>

      <div v-else-if="loading" class="glass-panel centered-copy">{{ t('common.loading') }}</div>
      <div v-else-if="failed" class="glass-panel centered-copy" role="alert">
        <p>{{ t('reservation.loadFailed') }}</p>
        <button type="button" class="btn btn-secondary-soft" @click="loadCalendar()">{{ t('reservation.retry') }}</button>
      </div>

      <div v-else>
        <div class="cal-legend">
          <span><i class="cal-dot" style="background:#0f7e7a"></i>Roman</span>
          <span><i class="cal-dot" style="background:#db2777"></i>Evka</span>
          <span><i class="cal-dot" style="background:#d97706"></i>{{ t('admin.pending') }}</span>
        </div>
        <div class="glass-panel calendar-shell calendar-shell-admin">
          <div ref="calendarRoot"></div>
        </div>
      </div>
    </section>
  `,
});

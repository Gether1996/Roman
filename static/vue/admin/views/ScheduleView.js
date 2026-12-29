const { defineComponent, onBeforeUnmount, onMounted, watch } = Vue;
const { useI18n } = VueI18n;

import { plural, toast, toastError } from '../ui.js';
import { adminComponents } from '../components.js';
import { dirtyEditors } from '../useContent.js';
import { TimeOff } from '../../components/TimeOff.js';
import { useSchedule, WEEK } from '../../utils/schedule.js';

export const ScheduleView = defineComponent({
  name: 'ScheduleView',
  components: { ...adminComponents, TimeOff },
  setup() {
    const { t } = useI18n();
    const schedule = useSchedule();
    const dayName = (day) => t(`days.long.${day}`, {}, { locale: 'sk' });

    const start = () => schedule.load().catch(() => null); // `failed` offers another try

    async function saveWorker(key) {
      const wrong = WEEK.find((item) => !schedule.hoursOk(key, item));
      if (wrong) {
        toast(`${key}: ${dayName(wrong.day)} – koniec musí byť po začiatku.`, 'error');
        return;
      }
      try {
        await schedule.save(key);
        toast(`Rozvrh – ${key} bol uložený.`);
      } catch (error) {
        toastError(error, 'Uloženie zlyhalo.');
      }
    }

    // The layout asks before leaving with unsaved changes
    const editor = Symbol('schedule');
    watch(schedule.anyDirty, (dirty) => (dirty ? dirtyEditors.add(editor) : dirtyEditors.delete(editor)));
    onBeforeUnmount(() => dirtyEditors.delete(editor));
    onMounted(start);

    return { WEEK, ...schedule, dayName, plural, start, saveWorker };
  },
  template: `
    <div>
      <a-page-head title="Rozvrh a voľno" subtitle="Voľno (dovolenka, lekár…) zablokuje dané časy, pracovné hodiny určujú, kedy si klienti môžu rezervovať termín." />

      <div v-if="!workers.Roman && loading" class="adm-loading"><i class="fa-solid fa-spinner fa-spin"></i> Načítavam…</div>
      <a-empty v-else-if="!workers.Roman" icon="fa-plug-circle-xmark" text="Rozvrh sa nepodarilo načítať. Skontrolujte pripojenie.">
        <button class="adm-btn is-primary" @click="start">Skúsiť znova</button>
      </a-empty>
      <template v-else>
        <time-off class="adm-card" skin="panel" lang="sk" :records="daysOff" :reload="() => load(true)" />

        <div class="adm-grid-2 adm-schedule-grid" style="align-items:start">
          <a-card v-for="key in ['Roman', 'Evka']" :key="key" :title="'Pracovný čas – ' + key" icon="fa-user-clock">
            <template #actions>
              <button class="adm-btn is-ghost is-sm" @click="copyFrom(key, key === 'Roman' ? 'Evka' : 'Roman')" :title="'Skopírovať hodiny od ' + (key === 'Roman' ? 'Evky' : 'Romana')"><i class="fa-regular fa-copy"></i><span class="hide-sm"> Ako {{ key === 'Roman' ? 'Evka' : 'Roman' }}</span></button>
            </template>
            <div class="adm-week">
              <div v-for="item in WEEK" :key="item.day" class="adm-week-row" :class="{ 'is-off': !works(key, item.name) }">
                <a-toggle :model-value="works(key, item.name)" @update:model-value="toggleDay(key, item.name)" :label="dayName(item.day)" />
                <div class="adm-week-hours">
                  <template v-if="works(key, item.name)">
                    <time-input v-model="workers[key].hours[item.day].start" />
                    <span class="adm-muted">–</span>
                    <time-input v-model="workers[key].hours[item.day].end" />
                  </template>
                  <span v-else class="adm-badge is-muted">nepracuje</span>
                </div>
                <small v-if="!hoursOk(key, item)" class="field-error" role="alert">Koniec musí byť po začiatku.</small>
              </div>
            </div>
            <a-field label="Koľko dní dopredu sa dá rezervovať online" hint="Napr. 30 = klienti vidia voľné termíny na najbližších 30 dní.">
              <a-number v-model="workers[key].days_ahead" :min="1" :max="365" :suffix="plural(workers[key].days_ahead, 'deň', 'dni', 'dní')" />
            </a-field>
            <div class="adm-week-save">
              <span role="status">{{ isDirty(key) ? 'Neuložené zmeny' : '' }}</span>
              <button v-if="isDirty(key)" class="adm-btn is-ghost" :disabled="saving[key]" @click="discard(key)">Vrátiť pôvodné</button>
              <button class="adm-btn is-primary" :disabled="!isDirty(key) || !isValid(key) || saving[key]" @click="saveWorker(key)">
                <i class="fa-solid" :class="saving[key] ? 'fa-spinner fa-spin' : 'fa-floppy-disk'"></i> Uložiť
              </button>
            </div>
          </a-card>
        </div>
      </template>
    </div>
  `,
});

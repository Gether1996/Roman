const { computed, defineComponent, nextTick, reactive, ref } = Vue;

/** Buttons of the website and of /sprava/ for components used in both. */
export const SKINS = {
  web: { main: 'btn btn-primary-strong', soft: 'btn btn-secondary-soft', danger: 'btn btn-danger-soft' },
  panel: { main: 'adm-btn is-primary', soft: 'adm-btn is-soft', danger: 'adm-btn is-soft is-danger' },
};

/** Overview made from utils/listing.js: filters, table (cards when it is narrow), sorting, pages and the bar with what is selected.
 *
 *  columns  [{ key, label, sort }], the content is in the slot #<key>="{ row, child, opened, toggle }"
 *  tools    [{ name, label, counted, fallback, options: [{ value, label }] }], tapping the active option returns to `fallback` when the tool has one
 *  sorts    [{ value: '-date', label }] for the narrow look without the heading
 *  tt       (key, params) => text, the page decides about the language
 *  Slots: #actions (of a row), #bar (buttons for the selected), #empty, #notice (buttons beside `notice` = what has just happened, shown while nothing is selected).
 *  A row with `children` can be opened, they look the same and are selected one by one. */
export const DataList = defineComponent({
  name: 'DataList',
  props: {
    list: Object, columns: Array, tools: Array, sorts: Array, label: String, rowLabel: Function, countLabel: Function, selectedLabel: String, notice: String,
    tt: Function, skin: { type: String, default: 'web' }, sortable: { type: Boolean, default: true },
  },
  setup(props) {
    const top = ref(null);
    const opened = reactive(new Set());
    const toggle = (row) => (opened.has(row.key) ? opened.delete(row.key) : opened.add(row.key));
    const shown = computed(() => props.list.visible.flatMap((row) => [
      { row, child: false }, ...(opened.has(row.key) ? row.children.map((child) => ({ row: child, child: true })) : []),
    ]));

    const direction = (column) => {
      if (props.list.sort === column.sort) return 'ascending';
      return props.list.sort === `-${column.sort}` ? 'descending' : 'none';
    };

    /** On a phone instead of the headings; a few rows need no sorting. */
    const sortSelect = computed(() => props.sortable && (props.list.total > 6 || props.list.isSorted));

    /** The whole row is one big checkbox, except for what has its own job. */
    function onRowClick(event, row) {
      if (event.target.closest('a, button, input, label') || String(window.getSelection())) return;
      props.list.toggle(row);
    }

    function pick(tool, option) {
      const active = props.list.filters[tool.name] === option.value;
      props.list.setFilter(tool.name, active && tool.fallback !== undefined ? tool.fallback : option.value);
    }

    async function goTo(page) {
      props.list.setPage(page);
      await nextTick();
      if (top.value?.getBoundingClientRect().top < 0) top.value.scrollIntoView({ block: 'start', behavior: 'instant' });
    }

    /** 1 … 4 5 6 … 15 */
    const pageNumbers = computed(() => {
      const { page, pages } = props.list;
      const near = Array.from({ length: pages }, (_, i) => i + 1).filter((n) => n === 1 || n === pages || Math.abs(n - page) <= 1);
      return near.flatMap((n, i) => (i && n - near[i - 1] > 1 ? [`gap${n}`, n] : [n]));
    });

    return { top, opened, toggle, shown, direction, sortSelect, onRowClick, pick, goTo, pageNumbers, css: computed(() => SKINS[props.skin]) };
  },
  template: `
    <div ref="top" class="list" :class="'is-' + skin">
      <div v-if="tools.length || sortSelect" class="list-tools" :class="{ 'is-sort-only': !tools.length }">
        <div v-for="tool in tools" :key="tool.name" class="list-seg" :class="{ 'is-counted': tool.counted }" role="group" :aria-label="tool.label">
          <button v-for="option in tool.options" :key="option.value" type="button" :aria-pressed="list.filters[tool.name] === option.value"
            @click="pick(tool, option)">
            {{ option.label }}<small v-if="tool.counted">{{ list.countOf(tool.name, option.value) }}</small>
          </button>
        </div>
        <label v-if="sortSelect" class="list-sort" :class="{ 'is-changed': list.isSorted }">
          <span>{{ tt('list.sort') }}<i class="fa-solid fa-arrow-down-wide-short" aria-hidden="true"></i></span>
          <select :value="list.sort" @change="list.setSort($event.target.value)">
            <option v-for="option in sorts" :key="option.value" :value="option.value">{{ option.label }}</option>
          </select>
        </label>
        <button v-if="list.isFiltered" type="button" class="list-link" @click="list.clearFilters()">
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>{{ tt('list.clearFilters') }}
        </button>
      </div>

      <div v-if="!list.total" class="list-empty"><slot name="empty"></slot></div>
      <table v-else class="list-table" role="table" :aria-label="label">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" class="list-check">
              <label><input type="checkbox" class="ui-check" :checked="list.pageSelected" :indeterminate.prop="!list.pageSelected && list.selected.size > 0"
                :aria-label="tt('list.selectPage')" @change="list.selectPage(!list.pageSelected)" /></label>
            </th>
            <th v-for="column in columns" :key="column.key" role="columnheader" :class="'is-' + column.key" :aria-sort="column.sort && sortable ? direction(column) : null">
              <button v-if="column.sort && sortable" type="button" @click="list.toggleSort(column.sort)">{{ column.label }}<i class="fa-solid"
                :class="{ ascending: 'fa-arrow-up', descending: 'fa-arrow-down', none: 'fa-sort' }[direction(column)]" aria-hidden="true"></i></button>
              <template v-else>{{ column.label }}</template>
            </th>
            <th role="columnheader" class="list-actions"><span class="visually-hidden">{{ tt('list.actions') }}</span></th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <tr v-for="{ row, child } in shown" :key="(child ? 'child-' : '') + row.key" role="row"
            :class="{ 'is-selected': list.isSelected(row), 'is-child': child, 'is-open': opened.has(row.key) }" @click="onRowClick($event, row)">
            <td role="cell" class="list-check">
              <label><input type="checkbox" class="ui-check" :checked="list.isSelected(row)" :indeterminate.prop="list.isPartly(row)"
                :aria-label="tt('list.select', { what: rowLabel(row) })" @change="list.toggle(row)" /></label>
            </td>
            <td v-for="column in columns" :key="column.key" role="cell" :class="'is-' + column.key">
              <slot :name="column.key" :row="row" :child="child" :opened="opened.has(row.key)" :toggle="() => toggle(row)"></slot>
            </td>
            <td role="cell" class="list-actions"><slot name="actions" :row="row"></slot></td>
          </tr>
        </tbody>
      </table>

      <nav v-if="list.needsPages" class="list-pages" :aria-label="tt('list.pages')">
        <span class="list-range">{{ tt('list.range', { from: list.first + 1, to: list.last, total: list.total }) }}</span>
        <span v-if="!list.onePage" class="list-page-buttons">
          <button type="button" :disabled="list.page === 1" :aria-label="tt('list.previous')" @click="goTo(list.page - 1)"><i class="fa-solid fa-chevron-left" aria-hidden="true"></i></button>
          <template v-for="n in pageNumbers" :key="n">
            <button v-if="typeof n === 'number'" type="button" class="is-number" :aria-current="n === list.page ? 'page' : null" :aria-label="tt('list.pageOf', { n, total: list.pages })" @click="goTo(n)">{{ n }}</button>
            <span v-else class="is-number" aria-hidden="true">…</span>
          </template>
          <button type="button" :disabled="list.page === list.pages" :aria-label="tt('list.next')" @click="goTo(list.page + 1)"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i></button>
        </span>
        <button type="button" class="list-link" @click="goTo(list.onePage ? 1 : 0)">{{ list.onePage ? tt('list.perPage', { n: list.perPage }) : tt('list.showAll', { n: list.total }) }}</button>
      </nav>

      <div v-if="list.selected.size" class="list-bar">
        <p><strong>{{ selectedLabel }}</strong><small v-if="list.hiddenSelected.size">{{ tt('list.hidden', { n: list.hiddenSelected.size }) }}</small></p>
        <button type="button" class="list-link" @click="list.clearSelection()">{{ tt('list.clearSelection') }}</button>
        <div>
          <button v-if="!list.pageSelected" type="button" class="list-link" @click="list.selectPage()">{{ tt('list.selectPage') }}</button>
          <button v-else-if="!list.foundSelected" type="button" class="list-link" @click="list.selectFound()">{{ tt('list.selectFound', { what: countLabel(list.foundCount) }) }}</button>
          <slot name="bar"></slot>
        </div>
      </div>
      <div v-else-if="notice" class="list-bar is-notice">
        <p>{{ notice }}</p>
        <div><slot name="notice"></slot></div>
      </div>
      <p class="visually-hidden" role="status">{{ list.selected.size ? selectedLabel : notice }}</p>
    </div>
  `,
});

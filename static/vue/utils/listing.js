const { computed, reactive, shallowRef, watch } = Vue;

/** The common ground of every overview: filters, sorting, pages and the selection. Drawn by components/DataList.js.
 *
 *  rows     ref with the rows, each has `key`
 *  idsOf    ids of the records behind a row (a row may stand for more of them)
 *  filters  { when: { fallback: 'upcoming', options: { upcoming: (row) => …, all: () => true } }, worker: { fallback: '', … } }
 *  sorts    { date: (a, b) => … }, `tie` decides when the chosen one does not (always ascending)
 *  sortFor  (filters) => 'date' | '-date', used until somebody chooses another one
 *
 *  Filters, sorting and the page are kept in the address (only what differs from the default), the selection only in memory.
 *  A list paged on the server can give DataList the same object made from its own answers. */
export function useListing({ rows, idsOf = (row) => [row.id], filters = {}, sorts, sortFor, tie = () => 0, perPage = 20 }) {
  const route = VueRouter.useRoute();
  const router = VueRouter.useRouter();
  const home = route.path;
  const names = Object.keys(filters);
  const state = reactive({ filters: {}, sort: '', page: 1 }); // page 0 = everything on one page

  function read(query) {
    names.forEach((name) => { state.filters[name] = query[name] in filters[name].options ? query[name] : filters[name].fallback; });
    state.sort = String(query.sort || '').replace(/^-/, '') in sorts ? query.sort : '';
    state.page = query.page === 'all' ? 0 : Math.max(1, Number.parseInt(query.page, 10) || 1);
  }
  read(route.query);
  watch(() => route.query, (query) => { if (route.path === home) read(query); });

  function change(patch) {
    Object.assign(state, patch);
    const query = { ...route.query };
    const put = (name, value) => { if (value) query[name] = value; else delete query[name]; };
    names.forEach((name) => put(name, state.filters[name] === filters[name].fallback ? '' : state.filters[name]));
    put('sort', state.sort);
    put('page', state.page === 0 ? 'all' : state.page > 1 ? String(state.page) : '');
    router.replace({ query, hash: route.hash });
  }

  const passes = (row, name, value) => !value || filters[name].options[value](row);
  const sort = computed(() => state.sort || sortFor(state.filters));
  const found = computed(() => {
    const down = sort.value.startsWith('-') ? -1 : 1;
    const compare = sorts[sort.value.replace('-', '')];
    return rows.value.filter((row) => names.every((name) => passes(row, name, state.filters[name])))
      .sort((a, b) => down * compare(a, b) || tie(a, b));
  });
  const total = computed(() => found.value.length);
  const pages = computed(() => (state.page === 0 ? 1 : Math.max(1, Math.ceil(total.value / perPage))));
  const page = computed(() => Math.min(Math.max(state.page, 1), pages.value));
  const first = computed(() => (state.page === 0 ? 0 : (page.value - 1) * perPage));
  const visible = computed(() => found.value.slice(first.value, state.page === 0 ? undefined : first.value + perPage));

  // The selection stays when the filter or the page changes; what is deleted leaves it.
  const selected = shallowRef(new Set());
  const allIds = (list) => list.flatMap(idsOf);
  const has = (row) => idsOf(row).every((id) => selected.value.has(id));
  watch(rows, (list) => {
    const known = new Set(allIds(list));
    if ([...selected.value].some((id) => !known.has(id))) selected.value = new Set([...selected.value].filter((id) => known.has(id)));
  });
  function mark(ids, on) {
    const next = new Set(selected.value);
    ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
    selected.value = next;
  }

  return reactive({
    filters: computed(() => state.filters),
    /** Rows this filter would show together with the other chosen ones */
    countOf: (name, value) => rows.value.filter((row) => names.every((other) => passes(row, other, other === name ? value : state.filters[other]))).length,
    setFilter: (name, value) => change({ filters: { ...state.filters, [name]: value }, page: 1 }),
    isFiltered: computed(() => names.some((name) => !filters[name].isView && state.filters[name] !== filters[name].fallback)),
    clearFilters: () => change({ filters: Object.fromEntries(names.map((name) => [name, filters[name].isView ? state.filters[name] : filters[name].fallback])), page: 1 }),

    sort,
    isSorted: computed(() => !!state.sort),
    setSort: (value) => change({ sort: value === sortFor(state.filters) ? '' : value, page: 1 }),
    toggleSort(name) {
      this.setSort(this.sort === name ? `-${name}` : name);
    },

    found, visible, total, pages, page, first,
    last: computed(() => first.value + visible.value.length),
    onePage: computed(() => state.page === 0),
    needsPages: computed(() => total.value > perPage),
    perPage,
    setPage: (value) => change({ page: value }),

    selected,
    isSelected: has,
    isPartly: (row) => !has(row) && idsOf(row).some((id) => selected.value.has(id)),
    toggle: (row) => mark(idsOf(row), !has(row)),
    selectPage: (on = true) => mark(allIds(visible.value), on),
    selectFound: () => mark(allIds(found.value), true),
    clearSelection: () => { selected.value = new Set(); },
    pageSelected: computed(() => visible.value.length > 0 && visible.value.every(has)),
    foundCount: computed(() => allIds(found.value).length), // records, not rows
    foundSelected: computed(() => found.value.length > 0 && found.value.every(has)),
    hiddenSelected: computed(() => {
      const shown = new Set(allIds(found.value));
      return new Set([...selected.value].filter((id) => !shown.has(id)));
    }),
  });
}

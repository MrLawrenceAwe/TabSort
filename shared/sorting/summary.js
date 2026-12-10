const EMPTY_SORT_SUMMARY = Object.freeze({
  sortableCount: 0,
  readyCount: 0,
  readyTabsLeadInOrder: true,
  tabOrderMatchesPlan: false,
});

export function createSortSummary(source = EMPTY_SORT_SUMMARY) {
  return {
    ...EMPTY_SORT_SUMMARY,
    ...(source || {}),
  };
}

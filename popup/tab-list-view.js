import { getPopupDocument, getPopupElement } from './elements.js';
import { renderTabRow } from './tab-row-view.js';

export function renderTabList(records, { isYouTubeLayoutOrganised = false, requestAction } = {}) {
  const table = getPopupElement('tabsTable');
  if (!table) return;
  const runtimeDocument = getPopupDocument();
  const tbody = table.tBodies[0] ?? table.createTBody();
  const focusedButton = runtimeDocument.activeElement;
  const rows = new Map(Array.from(tbody.rows, row => [row.dataset.tabId, row]));
  // Leave unchanged controls attached between pointerdown and click.
  let next = tbody.firstElementChild;
  for (const record of records) {
    const id = String(record.id);
    const row = rows.get(id) ?? runtimeDocument.createElement('tr');
    rows.delete(id);
    row.dataset.tabId = id;
    renderTabRow(row, record, isYouTubeLayoutOrganised, requestAction);
    if (row !== next) tbody.insertBefore(row, next);
    next = row.nextElementSibling;
  }
  for (const row of rows.values()) row.remove();
  table.classList.toggle('hide', records.length === 0);
  if (focusedButton?.matches('.tab-action-button') && tbody.contains(focusedButton) &&
      runtimeDocument.activeElement !== focusedButton) {
    focusedButton.focus({ preventScroll: true });
  }
}

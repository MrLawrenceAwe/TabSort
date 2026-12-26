import { hasReadyRemainingTime } from '../shared/tabs/sort-readiness.js';
import { TAB_LOAD_STATES } from '../shared/tabs/constants.js';
import { isFiniteNumber } from '../shared/guards.js';
import { RUNTIME_MESSAGE_TYPES } from '../shared/messages.js';
import {
  determineTabGuidance,
  getTabGuidanceLabel,
  TAB_GUIDANCE,
} from '../shared/tabs/guidance.js';

const COLUMNS = Object.freeze([
  { key: 'remaining-time', getter: formatRemainingStatus },
  { key: 'tab-position', getter: formatPosition },
]);

export function renderTabRow(row, tabRecord, isYouTubeLayoutOrganised, requestAction) {
  const columnCount = isYouTubeLayoutOrganised ? 3 : 4;
  if (row.cells.length && row.cells.length !== columnCount) row.replaceChildren();
  const titleCell = row.cells[0] ?? row.insertCell(0);
  titleCell.textContent = tabRecord.videoDetails?.title || tabRecord.browserTitle || tabRecord.url;
  titleCell.title = titleCell.textContent;

  const guidance = determineTabGuidance(tabRecord);
  row.classList.toggle('reload-required-row', guidance === TAB_GUIDANCE.RELOAD_TAB);
  if (!isYouTubeLayoutOrganised) {
    renderGuidanceCell(row, tabRecord, guidance, requestAction);
  }

  const firstInfoColumn = isYouTubeLayoutOrganised ? 1 : 2;
  COLUMNS.forEach((column, offset) => {
    const index = firstInfoColumn + offset;
    const cell = row.cells[index] ?? row.insertCell(index);
    cell.className = column.key;
    cell.textContent = column.getter(tabRecord, guidance);
  });

  const isReadyToSort = !tabRecord.pinned && !tabRecord.isLive && hasReadyRemainingTime(tabRecord);
  row.classList.toggle('ready-row', isReadyToSort && !isYouTubeLayoutOrganised);
}

function renderGuidanceCell(row, record, guidance, requestAction) {
  const cell = row.cells[1] ?? row.insertCell(1);
  cell.className = 'next-step';
  if (record.autoPreparationInProgress) {
    cell.textContent = 'Preparing in another window';
    return;
  }
  if (
    guidance === TAB_GUIDANCE.NONE ||
    guidance === TAB_GUIDANCE.WAIT_FOR_LOAD ||
    guidance === TAB_GUIDANCE.WAIT_FOR_VIDEO_DATA
  ) {
    cell.textContent =
      guidance === TAB_GUIDANCE.NONE ? '—' : getTabGuidanceLabel(guidance);
    return;
  }

  const actionType = guidance === TAB_GUIDANCE.RELOAD_TAB
    ? RUNTIME_MESSAGE_TYPES.RELOAD_TAB
    : RUNTIME_MESSAGE_TYPES.ACTIVATE_TAB;
  const label = getTabGuidanceLabel(guidance);
  const existing = cell.firstElementChild;
  if (existing?.getAttribute('data-action-type') === actionType) {
    if (!existing.disabled && existing.textContent !== label) existing.textContent = label;
    return;
  }
  cell.textContent = '';
  cell.appendChild(createActionButton(
    row.ownerDocument ?? globalThis.document, label, actionType, record.id, requestAction,
  ));
}

function createActionButton(runtimeDocument, text, actionType, tabId, requestAction) {
  const actionButton = runtimeDocument.createElement('button');
  actionButton.type = 'button';
  actionButton.setAttribute('data-action-type', actionType);
  actionButton.classList.add('tab-action-button');
  actionButton.textContent = text;
  actionButton.addEventListener('click', async () => {
    const originalText = actionButton.textContent;
    actionButton.disabled = true;
    actionButton.setAttribute?.('aria-busy', 'true');
    actionButton.textContent = actionType === RUNTIME_MESSAGE_TYPES.RELOAD_TAB
      ? 'Reloading…'
      : 'Switching…';
    try {
      await requestAction?.(actionType, { tabId });
    } finally {
      actionButton.disabled = false;
      actionButton.removeAttribute?.('aria-busy');
      actionButton.textContent = originalText;
    }
  });
  return actionButton;
}

export function formatRemainingStatus(record, guidance = determineTabGuidance(record)) {
  if (record.autoPreparationInProgress) return 'Auto-preparing…';
  if (record.isLive) return 'Live Stream';

  if (hasReadyRemainingTime(record)) {
    const formatted = formatRemaining(record.videoDetails.remainingSeconds);
    return record.loadState === TAB_LOAD_STATES.DISCARDED
      ? `${formatted} · Auto-prepared · sleeping`
      : formatted;
  }
  if (record.loadState === TAB_LOAD_STATES.DISCARDED) return 'Sleeping';
  if (record.loadState === TAB_LOAD_STATES.LOADING) return 'Loading tab';
  if (guidance === TAB_GUIDANCE.RELOAD_TAB) return 'Couldn’t read time';
  if (guidance === TAB_GUIDANCE.VIEW_TAB_TO_LOAD_TIME ||
      guidance === TAB_GUIDANCE.VIEW_TAB_TO_REFRESH_TIME) return 'Needs viewing';
  return 'Loading video';
}

function formatPosition(record) {
  const tabIndex = record.index;
  return isFiniteNumber(tabIndex) ? tabIndex + 1 : '';
}

function formatRemaining(seconds) {
  if (!isFiniteNumber(seconds)) return '—';
  const totalMinutes = Math.floor(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const wholeSeconds = Math.floor(seconds % 60);
  return hours < 1
    ? `${minutes}m ${wholeSeconds}s`
    : `${hours}h ${minutes}m ${wholeSeconds}s`;
}

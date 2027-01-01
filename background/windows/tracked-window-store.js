import { deriveSortState } from '../sorting/derive-state.js';
import { createSortSummary } from '../../shared/sorting/summary.js';
import { isValidWindowId } from '../../shared/guards.js';

function cloneTabRecord(record) {
  if (!record || typeof record !== 'object') return record;
  return {
    ...record,
    videoDetails: record.videoDetails ? { ...record.videoDetails } : null,
  };
}

function cloneTabRecordsById(tabRecordsById = {}) {
  return Object.fromEntries(
    Object.entries(tabRecordsById).map(([id, record]) => [id, cloneTabRecord(record)]),
  );
}

function createTrackedWindowStoreState() {
  return {
    tabRecordsById: {},
    orderedWindowTabs: [],
    groupOtherTabsBySite: false,
    sortStateDirty: false,
    targetVideoTabOrder: [],
    trackedTabOrder: [],
    isYouTubeLayoutOrganised: false,
    sortSummary: createSortSummary(),
    windowId: null,
    snapshotSignature: null,
    syncToken: 0,
  };
}

const trackedWindowState = createTrackedWindowStoreState();

export function invalidateSortState() {
  trackedWindowState.sortStateDirty = true;
}

export function getSortState() {
  // A command can request the current order before a deferred broadcast.
  if (trackedWindowState.sortStateDirty) {
    const { tabRecordsById, orderedWindowTabs, groupOtherTabsBySite } = trackedWindowState;
    setSortState(deriveSortState(Object.values(tabRecordsById), { orderedWindowTabs, groupOtherTabsBySite }));
  }
  return {
    targetVideoTabOrder: [...trackedWindowState.targetVideoTabOrder],
    trackedTabOrder: [...trackedWindowState.trackedTabOrder],
    isYouTubeLayoutOrganised: trackedWindowState.isYouTubeLayoutOrganised,
    sortSummary: createSortSummary(trackedWindowState.sortSummary),
  };
}

export function getSnapshotSignature() {
  return trackedWindowState.snapshotSignature;
}

export function getTrackedWindowId() {
  return isValidWindowId(trackedWindowState.windowId) ? trackedWindowState.windowId : null;
}

export function getTabRecord(tabId) {
  return cloneTabRecord(trackedWindowState.tabRecordsById[tabId] || null);
}

export function getTabRecordsById() {
  return cloneTabRecordsById(trackedWindowState.tabRecordsById);
}

export function listTabIds() {
  return Object.keys(trackedWindowState.tabRecordsById).map(Number);
}

export function replaceOrderedWindowTabs(tabs = [], { groupOtherTabsBySite = false } = {}) {
  trackedWindowState.groupOtherTabsBySite = Boolean(groupOtherTabsBySite);
  trackedWindowState.orderedWindowTabs = tabs
    .filter((tab) => tab && typeof tab.id === 'number')
    .map((tab) => ({
      id: tab.id,
      index: tab.index,
      pinned: Boolean(tab.pinned),
      groupId: tab.groupId ?? -1,
      url: tab.url ?? null,
    }))
    .sort((left, right) => left.index - right.index);
}

export function deleteTabFromOrderedWindow(tabId) {
  const previousLength = trackedWindowState.orderedWindowTabs.length;
  trackedWindowState.orderedWindowTabs = trackedWindowState.orderedWindowTabs.filter(
    (tab) => tab.id !== tabId,
  );
  return trackedWindowState.orderedWindowTabs.length !== previousLength;
}

export function canManageWindow(windowId) {
  return trackedWindowState.windowId == null || windowId === trackedWindowState.windowId;
}

export function resetTrackedWindowStore({ windowId = null } = {}) {
  const nextState = createTrackedWindowStoreState();
  nextState.windowId = isValidWindowId(windowId) ? windowId : null;
  Object.assign(trackedWindowState, nextState);
}

// Writes take defensive copies. Mutable record access is explicitly named.
export function replaceAllTabRecords(tabRecordsById = {}) {
  trackedWindowState.tabRecordsById = cloneTabRecordsById(tabRecordsById);
}

export function getMutableTabRecord(tabId) {
  return trackedWindowState.tabRecordsById[tabId] || null;
}

export function setTabRecord(tabId, record) {
  if (typeof tabId !== 'number' || !record) return;
  trackedWindowState.tabRecordsById[tabId] = cloneTabRecord(record);
}

export function deleteTabRecord(tabId) {
  if (!trackedWindowState.tabRecordsById[tabId]) return false;
  delete trackedWindowState.tabRecordsById[tabId];
  return true;
}

export function setSnapshotSignature(signature = null) {
  trackedWindowState.snapshotSignature = signature;
  return trackedWindowState.snapshotSignature;
}

export function nextSyncToken() {
  trackedWindowState.syncToken += 1;
  return trackedWindowState.syncToken;
}

export function isSyncTokenCurrent(syncToken) {
  return syncToken === trackedWindowState.syncToken;
}

export function setSortState({
  trackedTabOrder = [],
  targetVideoTabOrder = [],
  isYouTubeLayoutOrganised = false,
  sortSummary = createSortSummary(),
} = {}) {
  trackedWindowState.sortStateDirty = false;
  trackedWindowState.targetVideoTabOrder = [...targetVideoTabOrder];
  trackedWindowState.trackedTabOrder = [...trackedTabOrder];
  trackedWindowState.isYouTubeLayoutOrganised = Boolean(isYouTubeLayoutOrganised);
  trackedWindowState.sortSummary = createSortSummary(sortSummary);
}

export function setTrackedWindowId(windowId, { force = false } = {}) {
  if (isValidWindowId(windowId)) {
    if (force || !isValidWindowId(trackedWindowState.windowId)) {
      trackedWindowState.windowId = windowId;
    }
  } else if (force && windowId == null) {
    trackedWindowState.windowId = null;
  }
  return getTrackedWindowId();
}

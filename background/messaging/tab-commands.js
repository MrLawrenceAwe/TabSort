import { isFiniteNumber, isValidWindowId } from '../../shared/guards.js';
import { buildTabSnapshot } from '../tab-snapshot.js';
import { applyTabReloadStarted } from '../tabs/video-state.js';
import { updateSortStateAndBroadcast } from '../sorting/update-sort-state.js';
import { organiseTabs } from '../sorting/organise-tabs.js';
import { reloadChromeTab, updateTab } from '../tabs/chrome-tabs.js';
import { collectPlaybackMetricsBatch } from '../playback/collect.js';
import {
  getMutableTabRecord,
  getSortState,
  getTrackedWindowId,
  isSyncTokenCurrent,
  listTabIds,
} from '../windows/tracked-window-store.js';
import { reconcileWindowTabRecords } from '../tabs/reconcile-window.js';
import { hasReadyRemainingTime } from '../../shared/tabs/sort-readiness.js';
import { shouldRefreshRecordMetrics } from '../../shared/tabs/refresh-policy.js';
import { getPreparationWindowId } from '../auto-preparation/state.js';
import { logDebug } from '../../shared/log.js';

const PLAYBACK_REFRESH_WAIT_MS = 250;
const snapshotRefreshes = new Map();

async function refreshSnapshotPlayback(windowId) {
  let refresh = snapshotRefreshes.get(windowId);
  if (!refresh) {
    refresh = collectPlaybackMetricsBatch(listTabIds(), {
      shouldRefresh: shouldRefreshRecordMetrics,
    }).catch(error => logDebug('snapshot playback refresh failed', error))
      .finally(() => snapshotRefreshes.delete(windowId));
    snapshotRefreshes.set(windowId, refresh);
  }
  await waitForPlaybackRefresh(refresh);
}

// Continue slow reads in the background, with one deadline for the whole batch.
async function waitForPlaybackRefresh(refresh) {
  let timer;
  try {
    return await Promise.race([
      refresh.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), PLAYBACK_REFRESH_WAIT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveTabAction(message) {
  const tabId = message.tabId;
  if (!isFiniteNumber(tabId)) {
    return { error: 'invalidTabId' };
  }
  const record = getMutableTabRecord(tabId);
  if (!record) {
    return { error: 'tabNotTracked' };
  }
  if (
    isValidWindowId(message.windowId) &&
    isValidWindowId(record.windowId) &&
    message.windowId !== record.windowId
  ) {
    return { error: 'windowMismatch' };
  }
  return { record, tabId };
}

export async function activateTab(message) {
  const action = resolveTabAction(message);
  if (action.error) return { ok: false, error: action.error };
  const { tabId } = action;
  const didActivate = await updateTab(tabId, { active: true });
  return didActivate
    ? { ok: true, tabId }
    : { ok: false, error: 'activateFailed', tabId };
}

export async function reloadTab(message) {
  const action = resolveTabAction(message);
  if (action.error) return { ok: false, error: action.error };
  const { record, tabId } = action;
  const didReload = await reloadChromeTab(tabId);
  if (!didReload) {
    return { ok: false, error: 'reloadFailed', tabId };
  }

  applyTabReloadStarted(record);
  updateSortStateAndBroadcast();
  return { ok: true, tabId };
}

export async function getWindowSnapshot(message) {
  const requestedWindowId = isValidWindowId(message.windowId) ? message.windowId : null;
  if (requestedWindowId != null && requestedWindowId === getPreparationWindowId()) {
    return { ok: false, error: 'progressWindow', windowId: requestedWindowId };
  }
  const reconciliation = await reconcileWindowTabRecords(
    message.windowId,
    requestedWindowId != null ? { force: true } : undefined,
  );
  if (
    !reconciliation?.ok ||
    !reconciliation.applied ||
    (requestedWindowId != null && reconciliation.windowId !== requestedWindowId)
  ) {
    return {
      ok: false,
      error: reconciliation?.reason || 'windowSyncUnavailable',
      windowId: requestedWindowId,
    };
  }

  await refreshSnapshotPlayback(reconciliation.windowId);
  if (
    !isSyncTokenCurrent(reconciliation.syncToken) ||
    (requestedWindowId != null && getTrackedWindowId() !== requestedWindowId)
  ) {
    return { ok: false, error: 'windowSyncSuperseded', windowId: requestedWindowId };
  }
  return buildTabSnapshot();
}

export async function handleOrganiseTabs(message) {
  const targetWindowId = isValidWindowId(message.windowId)
    ? message.windowId
    : getTrackedWindowId();
  const reconciliation = await reconcileWindowTabRecords(
    targetWindowId,
    isValidWindowId(targetWindowId) ? { force: true } : undefined,
  );
  if (
    !reconciliation?.ok ||
    !reconciliation.applied ||
    (isValidWindowId(targetWindowId) && reconciliation.windowId !== targetWindowId)
  ) {
    return {
      ok: false,
      skippedReason: reconciliation?.reason || 'windowSyncUnavailable',
    };
  }

  // Keep the deadline for unresponsive tabs, but never commit an order based
  // on an old position while a previously ready video's read is outstanding.
  const pending = new Set();
  // The plan puts ready videos first so slow waiting tabs cannot occupy
  // every read slot before the sorting deadline.
  const { targetVideoTabOrder } = getSortState();
  const finished = await waitForPlaybackRefresh(collectPlaybackMetricsBatch(targetVideoTabOrder, {
    shouldRefresh(record) {
      if (record.pinned || record.isLive || !shouldRefreshRecordMetrics(record)) return false;
      pending.add(record.id);
      return true;
    },
    onApplied: id => pending.delete(id),
  }));
  // A partial batch has applied its fast readings but has not derived the order yet.
  if (!finished && isSyncTokenCurrent(reconciliation.syncToken)) updateSortStateAndBroadcast();

  if (isSyncTokenCurrent(reconciliation.syncToken) &&
      [...pending].some(id => hasReadyRemainingTime(getMutableTabRecord(id)))) {
    return { ok: false, skippedReason: 'playbackPending' };
  }

  const resolvedTargetWindowId = reconciliation.windowId;
  const organisationResult = await organiseTabs(resolvedTargetWindowId, {
    expectedSyncToken: reconciliation.syncToken,
  });
  if (isSyncTokenCurrent(reconciliation.syncToken)) {
    await reconcileWindowTabRecords(resolvedTargetWindowId, { force: true });
  }
  return organisationResult;
}

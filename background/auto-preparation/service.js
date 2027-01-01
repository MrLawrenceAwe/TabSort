import { flushPreparationSnapshot } from '../tab-snapshot.js';
import { applyAutoPreparedTime, applyVideoMetricsUnavailable } from '../tabs/video-state.js';
import { createAutoPreparationRunner } from './runner.js';
import { createPreparationWorkspace, matchesPreparationVideo } from './workspace.js';
import { setPreparingTabRecord } from './placeholder.js';
import { getAutoPreparation, autoPreparationState, getPreparationWindowId, setPreparationWindowId } from './state.js';
import { getTab, listWindowTabs, getTabLoadState } from '../tabs/chrome-tabs.js';
import { getTabRecord, getTrackedWindowId, setTabRecord } from '../windows/tracked-window-store.js';
import { reconcileTabRecord } from '../tabs/reconcile-tab-record.js';
import { reconcileWindowTabRecords } from '../tabs/reconcile-window.js';
import { derivePlaybackUpdate } from '../playback/derive-update.js';
import { applyPlaybackStateUpdate } from '../playback/apply-update.js';
import { logDebug } from '../../shared/log.js';
import { updateSortStateAndBroadcast } from '../sorting/update-sort-state.js';
import { hasReadyRemainingTime } from '../../shared/tabs/sort-readiness.js';
import { isPreparationCandidate } from '../../shared/tabs/preparation-eligibility.js';
import { getYouTubeVideoId } from '../../shared/youtube/urls.js';
import { RUNTIME_MESSAGE_TYPES } from '../../shared/messages.js';
import { openTikTokPipForAutoPreparation } from '../integrations/tiktok-pip.js';
import { saveAutoPreparedTab } from './session-cache.js';
import { queueAutoPreparationToolbarIndicator } from '../toolbar-indicator.js';
import { createSilentPlaybackPreparation } from './silent-playback.js';
import { createPreparationFocusRecovery } from './focus-recovery.js';
import { TAB_LOAD_STATES } from '../../shared/tabs/constants.js';

const workspace = createPreparationWorkspace();
const silentPlayback = createSilentPlaybackPreparation();
const focusRecovery = createPreparationFocusRecovery();
// Preparation owns its records; browsing a different window can freely replace
// the popup's tracked-window store without interrupting this run.
const preparationRecordsById = new Map();
let startAbortController = null;
let recoveryPromise = null;
// Retain the stopped progress page for cleanup without excluding its window
// from snapshot requests or focus tracking.
let stoppedProgressWindowId = null;

async function clearPreparationSession() {
  await silentPlayback.stop();
  await focusRecovery.reset();
  await workspace.finishSession();
  setPreparingTabRecord(null);
  preparationRecordsById.clear();
}

export function recoverAutoPreparation() {
  recoveryPromise ??= workspace.recover().catch(error => {
    recoveryPromise = null;
    throw error;
  });
  return recoveryPromise;
}

const runner = createAutoPreparationRunner({
  state: autoPreparationState,
  async inspect(tabId, windowId) {
    let tab;
    try { tab = await getTab(tabId); } catch { return null; }
    const isInPreparationWindow = workspace.transfer?.tabId === tabId && tab.windowId === workspace.windowId;
    if (!isInPreparationWindow && tab.windowId !== windowId) return null;
    // Queued tabs may have become ready through normal browsing since start.
    // Keep our private copy while preparing or when another window is tracked.
    const latest = !isInPreparationWindow && getTrackedWindowId() === windowId ? getTabRecord(tabId) : null;
    if (latest && getYouTubeVideoId(latest.url) === getYouTubeVideoId(tab.url)) preparationRecordsById.set(tabId, latest);
    const record = preparationRecordsById.get(tabId);
    const videoId = getYouTubeVideoId(tab.url);
    return {
      active: tab.active, discarded: tab.discarded, videoId,
      excluded: tab.pinned || record?.isLive || !matchesPreparationVideo(tab, videoId) || (!isInPreparationWindow && tab.active),
      loaded: !tab.discarded && tab.status === 'complete',
      ready: !tab.discarded &&
        videoId === getYouTubeVideoId(record?.url) && hasReadyRemainingTime(record),
      remainingSeconds: record?.videoDetails?.remainingSeconds,
    };
  },
  async moveTabToPreparationWindow(tabId, windowId) {
    const record = preparationRecordsById.get(tabId);
    if (!record) return false;
    setPreparingTabRecord(record);
    return workspace.moveTabToPreparationWindow(tabId, windowId, record.url);
  },
  async retryTabPreparation(tabId, _windowId, signal) {
    await silentPlayback.stop();
    await focusRecovery.reset();
    const tab = await getTab(tabId).catch(() => null);
    const record = preparationRecordsById.get(tabId);
    if (signal.aborted || !tab || !record || tab.pinned || record.isLive ||
        !tab.active || tab.windowId !== workspace.windowId ||
        workspace.transfer?.tabId !== tabId ||
        !matchesPreparationVideo(tab, getYouTubeVideoId(record.url))) return false;
    applyVideoMetricsUnavailable(record);
    await chrome.tabs.reload(tabId);
    return true;
  },
  async refresh(tabId, _windowId, remainingMs, runSignal) {
    if (runSignal.aborted || remainingMs <= 0) return;
    const deadlineController = new AbortController();
    const signal = AbortSignal.any([runSignal, deadlineController.signal]);
    const deadlineTimer = setTimeout(() => deadlineController.abort(), remainingMs);
    let applied = false;
    let ownsTab = false;
    const record = preparationRecordsById.get(tabId);
    const windowId = workspace.windowId;
    const requestedUrl = record?.url;
    try {
      const tab = await getTab(tabId);
      if (signal.aborted || tab.pinned || record?.isLive || !tab.active ||
          tab.windowId !== windowId || workspace.transfer?.tabId !== tabId ||
          !matchesPreparationVideo(tab, getYouTubeVideoId(requestedUrl))) return;
      ownsTab = true;
      const metrics = await silentPlayback.readMetrics(tabId, getYouTubeVideoId(requestedUrl), signal);
      if (signal.aborted || !metrics) return;
      const currentTab = await getTab(tabId);
      if (signal.aborted || currentTab.windowId !== windowId ||
          !matchesPreparationVideo(currentTab, getYouTubeVideoId(requestedUrl)) ||
          workspace.transfer?.tabId !== tabId) return;
      const update = derivePlaybackUpdate({
        metricsPayload: metrics, record, requestedUrl, currentTabUrl: currentTab.url,
        durationAuthority: 'media',
      });
      if (!update) return;
      // A valid media reading is usable before unrelated page requests finish.
      record.loadState = TAB_LOAD_STATES.LOADED;
      applyPlaybackStateUpdate(record, update, currentTab.url);
      applied = true;
    } finally {
      clearTimeout(deadlineTimer);
      // A cached sample cannot establish stability while fresh reads fail.
      if (!applied) applyVideoMetricsUnavailable(record);
      if (ownsTab && !signal.aborted) {
        if (hasReadyRemainingTime(record)) await focusRecovery.release();
        else await focusRecovery.recover(windowId, signal);
      }
    }
  },
  async finishTabPreparation(tabId, _windowId, { autoPrepared, wasDiscarded }) {
    await silentPlayback.stop();
    await focusRecovery.reset();
    const record = preparationRecordsById.get(tabId);
    // An interrupted settling period can leave a provisional time on an awake tab.
    if (!autoPrepared) applyVideoMetricsUnavailable(record);
    const transfer = workspace.transfer;
    const returned = await workspace.returnTab();
    setPreparingTabRecord(null);
    if (!returned) return;
    const sameVideo = matchesPreparationVideo(returned, getYouTubeVideoId(record?.url));
    if (autoPrepared && sameVideo && !(wasDiscarded && !returned.active)) {
      await saveAutoPreparedTab(record, { discarded: Boolean(returned.discarded), loading: returned.status === 'loading' });
    }
    // Never discard a tab the user has selected or navigated in the meantime.
    if (wasDiscarded && !returned.active && sameVideo) {
      // Chrome can replace the tab ID when discarding. Use the returned ID
      // instead of probing a tab that no longer exists. Persist the sleeping
      // result only after Chrome confirms that the discard happened: a failed
      // discard leaves the tab awake, where a sleeping cache would be stale.
      const discarded = await chrome.tabs.discard(tabId).catch(() => null);
      if (typeof discarded?.id === 'number' && discarded.discarded === true) {
        tabId = discarded.id;
        // returnTab cleared the journal, but the placeholder action still holds
        // this transfer while it waits for Stop to finish.
        if (transfer) transfer.tabId = tabId;
        if (autoPrepared) await saveAutoPreparedTab({ ...record, id: tabId });
      }
    }
    const tab = await getTab(tabId);
    if (tab.windowId !== getTrackedWindowId()) return;
    const stillCurrent = sameVideo && matchesPreparationVideo(tab, getYouTubeVideoId(record?.url));
    const next = reconcileTabRecord(tab, record ?? {}, getTabLoadState(tab), { videoChanged: !stillCurrent });
    if (autoPrepared && stillCurrent) {
      applyAutoPreparedTime(next, getYouTubeVideoId(record.url), record.videoDetails, tab.url);
    }
    setTabRecord(tab.id, next);
    updateSortStateAndBroadcast();
  },
  async cleanup({ completed } = {}) {
    await clearPreparationSession();
    const windowId = getPreparationWindowId();
    setPreparationWindowId(null);
    if (completed && windowId != null) await workspace.removeProgressTabs(windowId);
    else stoppedProgressWindowId = windowId;
  },
  publish(autoPreparation) {
    if (autoPreparation.status !== 'running') flushPreparationSnapshot();
    void queueAutoPreparationToolbarIndicator(autoPreparation);
    void chrome.runtime.sendMessage({
      type: RUNTIME_MESSAGE_TYPES.AUTO_PREPARATION_UPDATED, autoPreparation,
    }).catch(error => logDebug('auto-preparation broadcast failed', error));
  },
});

export async function startAutoPreparation(message) {
  if (startAbortController || getAutoPreparation().status === 'running') return { ok: false, error: 'alreadyAutoPreparing' };
  const startController = new AbortController();
  const { signal } = startController;
  startAbortController = startController;
  try {
    await recoverAutoPreparation();
    if (signal.aborted) return { ok: false, error: 'startCancelled' };
    await workspace.finishSession();
    if (signal.aborted) return { ok: false, error: 'startCancelled' };
    const result = await reconcileWindowTabRecords(message.windowId, { force: true });
    if (signal.aborted) return { ok: false, error: 'startCancelled' };
    if (!result.applied) return { ok: false, error: 'windowUnavailable' };
    // Use the reconciliation's snapshot throughout setup: focus changes can
    // replace the tracked-window store at any subsequent asynchronous boundary.
    const candidates = Object.values(result.tabRecordsById);
    const windowTabs = await listWindowTabs(result.windowId);
    if (signal.aborted) return { ok: false, error: 'startCancelled' };
    if (!windowTabs?.length) return { ok: false, error: 'windowUnavailable' };
    const items = candidates
      .filter(isPreparationCandidate)
      .sort((a, b) => a.index - b.index)
      .map(record => ({ id: record.id, videoId: getYouTubeVideoId(record.url),
        title: record.videoDetails?.title || record.browserTitle || 'YouTube video' }));
    if (!items.length) return { ok: false, error: 'noEligibleTabs' };
    const tiktokPip = message.openTikTokPip === true
      ? await openTikTokPipForAutoPreparation(result.windowId, { signal })
      : null;
    if (signal.aborted) return { ok: false, error: 'startCancelled' };
    const existing = stoppedProgressWindowId;
    if (existing != null) {
      const removed = await workspace.removeProgressTabs(existing, { signal });
      if (!removed) return { ok: false, error: 'startCancelled' };
      stoppedProgressWindowId = null;
      if (signal.aborted) return { ok: false, error: 'startCancelled' };
    }
    for (const record of candidates) preparationRecordsById.set(record.id, record);
    const windowId = await workspace.create(result.windowId);
    if (signal.aborted) {
      await workspace.discardUnstartedWorkspace();
      await clearPreparationSession();
      return { ok: false, error: 'startCancelled' };
    }
    setPreparationWindowId(windowId);
    return { ...runner.start(result.windowId, items), tiktokPip };
  } catch (error) {
    await clearPreparationSession();
    throw error;
  } finally {
    if (startAbortController === startController) startAbortController = null;
  }
}

export async function stopAutoPreparation() {
  if (startAbortController) {
    startAbortController.abort();
    return { ok: true, autoPreparation: getAutoPreparation() };
  }
  await runner.stop();
  return { ok: true, autoPreparation: getAutoPreparation() };
}

export async function stopAndReturnPreparationVideo(placeholderTab) {
  const url = new URL(placeholderTab?.url);
  const originalUrl = url.searchParams.get('url');
  const originalTabId = Number(url.searchParams.get('tabId'));
  url.search = '';
  url.hash = '';
  if (url.href !== chrome.runtime.getURL('preparation/placeholder.html') ||
      !Number.isInteger(placeholderTab?.id) || !Number.isInteger(originalTabId) ||
      originalTabId <= 0 || !getYouTubeVideoId(originalUrl)) {
    throw new Error('The original video URL is unavailable.');
  }
  // Keep the transfer reference: Chrome can replace its video ID while Stop
  // returns the tab. The placeholder URL still contains the original ID.
  const transfer = workspace.transfer?.placeholderId === placeholderTab.id ? workspace.transfer : null;
  // Recovery links can outlive their run. Only stop the transfer we own.
  if (transfer) await stopAutoPreparation();
  // Stop removes the placeholder. Finish selecting the video in the worker,
  // whose lifetime does not depend on that page remaining open.
  let tab;
  try { tab = await getTab(transfer?.tabId ?? originalTabId); } catch { /* Video was closed. */ }
  let selected;
  if (matchesPreparationVideo(tab, getYouTubeVideoId(originalUrl))) {
    selected = await chrome.tabs.update(tab.id, { active: true });
  } else {
    const current = await getTab(placeholderTab.id);
    if (current.url !== placeholderTab.url || (current.pendingUrl && current.pendingUrl !== current.url)) {
      throw new Error('The placeholder has navigated away.');
    }
    selected = await chrome.tabs.update(current.id, { url: originalUrl, active: true });
  }
  await chrome.windows.update(selected.windowId, { focused: true });
  return { ok: true };
}

export function onAutoPreparationWindowRemoved(windowId) {
  if (windowId === stoppedProgressWindowId) stoppedProgressWindowId = null;
  if (windowId === getPreparationWindowId()) {
    setPreparationWindowId(null);
    void runner.stop('Preparation window closed. Use the placeholder to reopen its video.');
  }
}


export async function onAutoPreparationTabReplaced(addedTabId, removedTabId) {
  silentPlayback.replaceTabId(addedTabId, removedTabId);
  const record = preparationRecordsById.get(removedTabId);
  if (record) {
    record.id = addedTabId;
    preparationRecordsById.delete(removedTabId);
    preparationRecordsById.set(addedTabId, record);
  }
  runner.replaceTabId(addedTabId, removedTabId);
  await workspace.replaceTabId(addedTabId, removedTabId);
}

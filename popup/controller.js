import { createSortSummary } from '../shared/sorting/summary.js';
import { isPreparationCandidate } from '../shared/tabs/preparation-eligibility.js';
import { createBacklogSummary, formatBacklogSummary } from './backlog-summary.js';
import { POPUP_LOG_LEVELS, toErrorMessage } from '../shared/log.js';
import { RUNTIME_MESSAGE_TYPES } from '../shared/messages.js';
import { loadPreferences, savePreferences } from '../shared/preferences.js';
import { createRuntimeClient } from './runtime-client.js';
import { createTabSnapshotClient } from './tab-snapshot-client.js';
import { createSnapshotPoller } from './snapshot-poller.js';
import { renderTabList } from './tab-list-view.js';
import { renderPopupControls, setNextStepHeaderVisible, shouldShowTikTokPipOption } from './controls-view.js';
import {
  initializePopupDom,
  getPopupElement,
  setErrorMessage,
  setNoticeMessage,
  setStateMessage,
  setBacklogSummary,
} from './elements.js';
import {
  isSnapshotForActiveWindow,
  popupState,
  applyPopupState,
  setActiveWindowId,
} from './store.js';

const SNAPSHOT_RETRY_DELAY_MS = 150;
const SNAPSHOT_MAX_ATTEMPTS = 2;
const SNAPSHOT_POLL_DELAY_MS = 1000;

let isPopupOpen = false;

const runtimeClient = createRuntimeClient({
  getActiveWindowId: () => popupState.activeWindowId,
  setActiveWindowId,
});
const snapshotClient = createTabSnapshotClient({
  requestRuntimeMessage: runtimeClient.requestRuntimeMessage,
  syncActiveWindow: runtimeClient.syncActiveWindow,
  retryDelayMs: SNAPSHOT_RETRY_DELAY_MS,
  maxAttempts: SNAPSHOT_MAX_ATTEMPTS,
});

async function loadSnapshot() {
  try {
    const snapshot = await snapshotClient.loadSnapshot();
    setErrorMessage('');
    return snapshot;
  } catch (error) {
    setErrorMessage('Could not load tab data. Retrying…');
    runtimeClient.logPopupError('Failed to load tab records', error);
    return null;
  }
}

const snapshotPoller = createSnapshotPoller({
  delayMs: SNAPSHOT_POLL_DELAY_MS,
  isPopupOpen: () => isPopupOpen,
  loadSnapshot,
  logPopupError: runtimeClient.logPopupError,
  onSnapshot: renderAndScheduleSnapshot,
});

async function runWithPopupErrorLogging(task, context) {
  try {
    return await task();
  } catch (error) {
    runtimeClient.logPopupError(context, error);
    return null;
  }
}

async function initializePopupPreferences() {
  const options = await loadPreferences();
  const groupOtherTabsToggle = getPopupElement('groupOtherTabsToggle');
  const openTikTokPipToggle = getPopupElement('openTikTokPipToggle');

  for (const [toggle, key] of [
    [groupOtherTabsToggle, 'groupOtherTabsBySite'],
    [openTikTokPipToggle, 'openTikTokPipOnAutoPrepare'],
  ]) {
    if (!toggle) continue;
    toggle.checked = Boolean(options[key]);
    toggle.addEventListener('change', async () => {
      toggle.disabled = true;
      try {
        await savePreferences({ [key]: toggle.checked });
        if (key === 'groupOtherTabsBySite') {
          await runWithPopupErrorLogging(loadInitialSnapshot, 'Failed to refresh tab order');
        }
      } catch (error) {
        toggle.checked = Boolean((await loadPreferences())[key]);
        setErrorMessage('Could not save the setting. Try again.');
        runtimeClient.logPopupError('Saving preference failed', error);
      } finally { toggle.disabled = false; }
    });
  }
}

export function applyTabSnapshot(snapshot) {
  if (!snapshot) return;
  const records = (snapshot.trackedTabOrder ?? [])
    .map(tabId => snapshot.tabRecordsById?.[tabId])
    .filter(Boolean);
  const isYouTubeLayoutOrganised = snapshot.isYouTubeLayoutOrganised === true &&
    snapshot.autoPreparation?.status !== 'running';
  applyPopupState({
    isYouTubeLayoutOrganised,
    sortSummary: createSortSummary(snapshot.sortSummary),
    preparationCandidateCount: records.filter(isPreparationCandidate).length,
    autoPreparation: snapshot.autoPreparation ?? { status: 'idle' },
  });
  setErrorMessage('');
  setNextStepHeaderVisible(!isYouTubeLayoutOrganised);
  renderTabList(records, { isYouTubeLayoutOrganised, requestAction });
  setStateMessage(records.length ? '' : 'No YouTube video tabs in this window.');
  setBacklogSummary(formatBacklogSummary(createBacklogSummary(records)));
  renderPopupControls();
}

function renderAndScheduleSnapshot(snapshot) {
  applyTabSnapshot(snapshot);
  snapshotPoller.scheduleIfNeeded(snapshot);
}

async function loadInitialSnapshot() {
  const snapshot = await loadSnapshot();
  if (!isPopupOpen) return;
  if (!snapshot) {
    setStateMessage('Tab data is unavailable.');
    snapshotPoller.scheduleIfNeeded(null);
    return;
  }
  renderAndScheduleSnapshot(snapshot);
}

const ACTION_ERROR_MESSAGES = Object.freeze({
  invalidTabId: 'That tab is no longer available.',
  tabNotTracked: 'That YouTube tab is no longer being tracked.',
  windowMismatch: 'The tab moved to another window. Reopen the popup and try again.',
  activateFailed: 'Could not view that tab.',
  reloadFailed: 'Could not reload that tab.',
});

async function requestAction(type, data) {
  setErrorMessage('');
  setNoticeMessage('');
  try {
    const response = await runtimeClient.requestRuntimeMessage(type, data);
    if (response?.ok === true) return true;
    setErrorMessage(ACTION_ERROR_MESSAGES[response?.error] || 'The tab action could not be completed.');
  } catch (error) {
    setErrorMessage('The tab action could not be completed. Try again.');
    runtimeClient.logPopupError('Tab action failed', error);
  }
  return false;
}

async function runPopupAction(busyKey, errorMessage, errorContext, task) {
  applyPopupState({ [busyKey]: true });
  snapshotPoller.setPaused(true);
  setErrorMessage('');
  setNoticeMessage('');
  renderPopupControls();
  try {
    await task();
  } catch (error) {
    setErrorMessage(errorMessage);
    runtimeClient.logPopupError(errorContext, error);
  } finally {
    applyPopupState({ [busyKey]: false });
    snapshotPoller.setPaused(false);
    renderPopupControls();
  }
}

async function requestAutoPrepare() {
  if (popupState.isStartingAutoPreparation || popupState.autoPreparation.status === 'running') return;
  await runPopupAction('isStartingAutoPreparation',
    'Could not start auto-preparation. Try again.', 'Starting auto-preparation failed', async () => {
      const response = await runtimeClient.requestRuntimeMessage(
        RUNTIME_MESSAGE_TYPES.START_AUTO_PREPARATION,
        { openTikTokPip: shouldShowTikTokPipOption(popupState.preparationCandidateCount) &&
          Boolean(getPopupElement('openTikTokPipToggle')?.checked) },
      );
      if (response?.ok !== true) setErrorMessage('Could not start auto-preparation. Reopen TabSort and try again.');
    });
}

async function requestStopAutoPreparation() {
  await requestAction(RUNTIME_MESSAGE_TYPES.STOP_AUTO_PREPARATION);
}

async function requestOrganise() {
  if (popupState.isOrganising || (popupState.isStartingAutoPreparation || popupState.autoPreparation.status === 'running')) return;
  await runPopupAction('isOrganising',
    'Could not organise the tabs. Try again.', 'Organising tabs failed', async () => {
      const response = await runtimeClient.requestRuntimeMessage(RUNTIME_MESSAGE_TYPES.ORGANISE_TABS);
      if (response?.skippedReason === 'playbackPending') {
        setNoticeMessage('Still checking video times. Tabs were not moved. Try again shortly.');
        return;
      }
      if (response?.ok !== true) {
        setErrorMessage('Could not organise the tabs. Try again.');
        return;
      }
      if (response.orderChanged) setNoticeMessage('Tab order updated.');
    });
}

function createSnapshotMessageListener() {
  return (message) => {
    if (message?.type === RUNTIME_MESSAGE_TYPES.AUTO_PREPARATION_UPDATED && message.autoPreparation) {
      applyPopupState({ autoPreparation: message.autoPreparation });
      renderPopupControls();
      snapshotPoller.setPaused(message.autoPreparation.status === 'running');
      if (message.autoPreparation.status !== 'running') {
        void runWithPopupErrorLogging(loadInitialSnapshot, 'Failed to refresh after auto-preparation');
      }
      return;
    }
    if (message?.type === RUNTIME_MESSAGE_TYPES.TAB_SNAPSHOT_UPDATED && message.payload) {
      if (!isSnapshotForActiveWindow(message.payload)) return;
      Promise.resolve().then(() => {
        renderAndScheduleSnapshot(message.payload);
      }).catch((error) => {
        runtimeClient.logPopupError('Failed to render incoming snapshot', error);
      });
    }
  };
}

function registerPopupControls() {
  getPopupElement('autoPrepareButton')?.addEventListener('click', requestAutoPrepare);
  getPopupElement('stopAutoPreparationButton')?.addEventListener('click', requestStopAutoPreparation);
  const organiseButton = getPopupElement('organiseButton');
  if (organiseButton) {
    organiseButton.addEventListener('click', requestOrganise);
  }
}

function registerPopupLifecycle(messageListener) {
  chrome.runtime.onMessage.addListener(messageListener);
  window.addEventListener('unload', () => {
    isPopupOpen = false;
    snapshotPoller.setPaused(true);
    chrome.runtime.onMessage.removeListener(messageListener);
  });
}

export async function initializePopup() {
  isPopupOpen = true;
  initializePopupDom();
  renderPopupControls();
  setErrorMessage('');
  setNoticeMessage('');
  setStateMessage('Loading YouTube video tabs…');

  const messageListener = createSnapshotMessageListener();
  registerPopupControls();
  registerPopupLifecycle(messageListener);

  await runWithPopupErrorLogging(runtimeClient.syncActiveWindow, 'Failed to refresh active context');
  await runWithPopupErrorLogging(initializePopupPreferences, 'Failed to set up option controls');
  if (!isPopupOpen) return;
  await runWithPopupErrorLogging(loadInitialSnapshot, 'Failed to request initial snapshot');
}

function canBootstrapPopup() {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    Boolean(globalThis.chrome?.runtime?.sendMessage)
  );
}

if (canBootstrapPopup()) {
  initializePopup().catch((error) => {
    runtimeClient.logPopupMessage(
      POPUP_LOG_LEVELS.ERROR,
      `Failed to initialize popup: ${toErrorMessage(error)}`,
    );
  });
}

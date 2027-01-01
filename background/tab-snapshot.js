import { getAutoPreparation } from './auto-preparation/state.js';
import { logDebug } from '../shared/log.js';
import { RUNTIME_MESSAGE_TYPES } from '../shared/messages.js';
import {
  getSnapshotSignature,
  getSortState,
  getTabRecordsById,
  getTrackedWindowId,
  setSnapshotSignature,
} from './windows/tracked-window-store.js';

export function buildTabSnapshot() {
  const { trackedTabOrder, isYouTubeLayoutOrganised, sortSummary } = getSortState();
  return {
    windowId: getTrackedWindowId(),
    autoPreparation: getAutoPreparation(),
    tabRecordsById: getTabRecordsById(),
    trackedTabOrder,
    isYouTubeLayoutOrganised,
    sortSummary,
  };
}

// The progress page only consumes lightweight progress events. Keep sort state
// current for commands, but defer cloning and serializing the window when the
// popup is closed. A late context lookup must never publish an old snapshot.
let deferred = false;
let checkingPopup = false;
let recheckPopup = false;

export function flushPreparationSnapshot() {
  if (deferred) broadcastSnapshotUpdate();
}

export function broadcastSnapshotUpdate({ force = false } = {}) {
  if (!force && getAutoPreparation().status === 'running') {
    deferred = true;
    if (checkingPopup) {
      // An empty result can predate a popup opened during the lookup.
      recheckPopup = true;
      return;
    }
    checkingPopup = true;
    recheckPopup = false;
    chrome.runtime.getContexts({ documentUrls: [chrome.runtime.getURL('popup/popup.html')] })
      .then(contexts => contexts.length > 0, () => true)
      .then(visible => {
        checkingPopup = false;
        if (!deferred) return;
        if (visible) sendSnapshot(false);
        else if (recheckPopup) broadcastSnapshotUpdate();
      });
    return;
  }
  sendSnapshot(force);
}

function sendSnapshot(force) {
  deferred = false;
  try {
    const snapshot = buildTabSnapshot();
    const signature = JSON.stringify(snapshot);
    if (!force && signature === getSnapshotSignature()) return;
    setSnapshotSignature(signature);

    void chrome.runtime.sendMessage(
      { type: RUNTIME_MESSAGE_TYPES.TAB_SNAPSHOT_UPDATED, payload: snapshot },
    ).catch(error => {
      if (!/Receiving end/i.test(error.message)) logDebug('broadcast warning', error);
    });
  } catch (error) {
    logDebug('broadcastSnapshotUpdate failed', error);
  }
}

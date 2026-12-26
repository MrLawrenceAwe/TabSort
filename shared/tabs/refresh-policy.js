import { hasReadyRemainingTime } from './sort-readiness.js';
import { TAB_LOAD_STATES } from './constants.js';
import {
  canLoadingStillSettle,
  canMediaStillSettle,
  canVideoTransitionStillSettle,
} from './grace-periods.js';

export function shouldPollRecord(record, { now = Date.now } = {}) {
  if (!record) return false;
  // Initial reads, ad completion and live status changes may have no navigation event.
  if (record.isLive || record.needsPlaybackRead) return record.loadState === TAB_LOAD_STATES.LOADED;

  // Awake readings change as playback advances or seeks,
  // even in a background tab. Sleeping preparation snapshots remain cached.
  if (record.loadState === TAB_LOAD_STATES.LOADED && hasReadyRemainingTime(record)) return true;

  const nowMs = now();
  if (record.loadState === TAB_LOAD_STATES.LOADED && record.remainingSecondsStale) {
    const waitingForContentScript =
      !record.contentScriptReady && canVideoTransitionStillSettle(record, nowMs);
    const waitingForVideoElement =
      record.isActive &&
      record.contentScriptReady &&
      !record.playbackMetricsReady &&
      canMediaStillSettle(record, nowMs);
    return waitingForContentScript || waitingForVideoElement;
  }

  return record.loadState === TAB_LOAD_STATES.LOADING && canLoadingStillSettle(record, nowMs);
}

export function shouldRefreshRecordMetrics(record, options = {}) {
  if (!record || record.loadState !== TAB_LOAD_STATES.LOADED) return false;
  if (shouldPollRecord(record, options)) return true;
  return Boolean(record.remainingSecondsStale && record.isActive && !record.isHidden);
}

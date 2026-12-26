import { TAB_LOAD_STATES } from '../../shared/tabs/constants.js';
import { createTabRecord } from './record.js';
import { clearRemainingTime } from './video-state.js';

export function reconcileTabRecord(
  tab,
  previousRecord = {},
  nextLoadState,
  { videoChanged = false } = {},
) {
  const isLoaded = nextLoadState === TAB_LOAD_STATES.LOADED;
  const isDiscarded = nextLoadState === TAB_LOAD_STATES.DISCARDED;
  const loadStateChanged = previousRecord.loadState && previousRecord.loadState !== nextLoadState;
  const keepsAutoPreparedTime =
    !videoChanged && Boolean(previousRecord.hasAutoPreparedTime) &&
    (isDiscarded || (previousRecord.loadState === TAB_LOAD_STATES.LOADING &&
      !previousRecord.remainingSecondsStale));
  const timestamp = Date.now();

  const record = createTabRecord(tab.id, tab.windowId, {
    url: tab.url,
    browserTitle: tab.title || null,
    index: tab.index,
    pinned: Boolean(tab.pinned),
    loadState: nextLoadState,
    contentScriptReady:
      isLoaded && !videoChanged ? Boolean(previousRecord.contentScriptReady) : false,
    // A window switch rebuilds records without a Chrome load event. Keep the
    // initial read pending across reconciliations until a snapshot requests it.
    needsPlaybackRead: isLoaded && (!previousRecord.loadState || previousRecord.needsPlaybackRead),
    playbackMetricsReady:
      isLoaded && !videoChanged ? Boolean(previousRecord.playbackMetricsReady) : false,
    isLive: videoChanged ? false : Boolean(previousRecord.isLive),
    isActive: Boolean(tab.active),
    isHidden: Boolean(tab.hidden),
    videoDetails: videoChanged ? null : previousRecord.videoDetails || null,
    loadingStartedAt: previousRecord.loadingStartedAt ?? null,
    loadedAt: previousRecord.loadedAt ?? null,
    transitionStartedAt: previousRecord.transitionStartedAt ?? null,
    metricsWaitStartedAt: videoChanged ? null : previousRecord.metricsWaitStartedAt ?? null,
    hasAutoPreparedTime:
      !videoChanged && Boolean(previousRecord.hasAutoPreparedTime),
    remainingSecondsStale:
      (!isLoaded && !keepsAutoPreparedTime) ||
      previousRecord.remainingSecondsStale !== false ||
      (loadStateChanged && !keepsAutoPreparedTime) ||
      videoChanged,
  });

  if (nextLoadState === TAB_LOAD_STATES.LOADING) {
    if (previousRecord.loadState !== TAB_LOAD_STATES.LOADING || typeof record.loadingStartedAt !== 'number') {
      record.loadingStartedAt = timestamp;
    }
  } else {
    record.loadingStartedAt = null;
  }

  if (
    (previousRecord.loadState === TAB_LOAD_STATES.DISCARDED ||
      previousRecord.loadState === TAB_LOAD_STATES.LOADING) &&
    nextLoadState === TAB_LOAD_STATES.LOADED
  ) {
    record.loadedAt = timestamp;
    record.transitionStartedAt = timestamp;
  } else if (videoChanged) {
    record.transitionStartedAt = timestamp;
  }

  if ((!isLoaded && !keepsAutoPreparedTime || videoChanged) && record.videoDetails) {
    clearRemainingTime(record);
  }

  return record;
}

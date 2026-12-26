import { RUNTIME_MESSAGE_TYPES } from '../../../shared/messages.js';
import { isFiniteNumber, toFiniteNumber, toPositiveFiniteNumber } from '../../../shared/guards.js';
import { getPrimaryVideoElement } from './elements.js';

function getYouTubePlayer(environment = globalThis) {
  const runtimeDocument = environment.document ?? globalThis.document;
  return runtimeDocument?.querySelector?.('#movie_player') || null;
}

export function getVideoDurationSeconds(video, player) {
  return (
    toPositiveFiniteNumber(video?.duration) ??
    toPositiveFiniteNumber(player?.getDuration?.())
  );
}

function getVideoCurrentTimeSeconds(video, player) {
  return toFiniteNumber(video?.currentTime) ?? toFiniteNumber(player?.getCurrentTime?.());
}

function collectVideoMetrics({
  environment,
  collectPageDetails,
  isCurrentPlaybackReady,
  tryMarkPlaybackReady,
}) {
  const video = getPrimaryVideoElement(environment);
  const player = getYouTubePlayer(environment);
  const details = collectPageDetails();
  const owner = video?.closest?.('.html5-video-player') ?? player;
  const isAdShowing = owner?.classList?.contains('ad-showing') === true;
  if (!isAdShowing) tryMarkPlaybackReady?.({ notify: false });
  return {
    title: details.title || null,
    url: details.url,
    isAdShowing,
    playbackMetricsReady: !isAdShowing && isCurrentPlaybackReady(),
    metadataDurationSeconds: isFiniteNumber(details.durationSeconds) ? details.durationSeconds : null,
    isLive: Boolean(details.isLive),
    mediaDurationSeconds: isAdShowing ? null : getVideoDurationSeconds(video, player),
    positionSeconds: isAdShowing ? null : getVideoCurrentTimeSeconds(video, player),
  };
}

export function handleCollectVideoMetricsMessage(message, sendResponse, options) {
  if (!message || message.type !== RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS) return false;
  sendResponse(collectVideoMetrics(options));
  return true;
}

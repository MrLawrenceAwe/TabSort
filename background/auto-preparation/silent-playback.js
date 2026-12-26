// Serialized by chrome.scripting: keep every dependency inside this function.
export function controlSilentPlayback(videoId, token, operation) {
  const key = '__tabSortSilentPreparation';
  const store = globalThis[key] ??= { current: null, cancelled: new Set() };
  if (operation === 'stop') {
    store.cancelled.add(token);
    if (store.current?.token === token) store.current.finish(false);
    return false;
  }
  if (store.cancelled.has(token)) return false;
  const url = new URL(location.href);
  const currentId = url.pathname.startsWith('/shorts/')
    ? url.pathname.split('/')[2] : url.searchParams.get('v');
  if (currentId !== videoId) return false;
  const isShort = url.pathname.startsWith('/shorts/');
  const video = isShort
    ? document.querySelector('ytd-reel-video-renderer[is-active] video') ||
      document.querySelector('#shorts-player video')
    : document.querySelector('#movie_player video') || document.querySelector('video');
  if (!video) return false;
  const player = video.closest?.('.html5-video-player') ||
    document.querySelector(isShort ? '#shorts-player' : '#movie_player');
  const isAdvert = () => player?.classList?.contains('ad-showing') === true;
  const data = player?.getVideoData?.();
  // Live players can have infinite duration. Let the worker read that status
  // immediately, even when playback has not started.
  if (data?.isLive === true && !isAdvert() && (!data.video_id || data.video_id === videoId)) {
    return operation === 'metrics' ? { url: location.href, isLive: true } : true;
  }
  if (operation === 'metrics') {
    if (data?.video_id && data.video_id !== videoId) return null;
    if (isAdvert() || video.seeking || !video.paused ||
        video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0 ||
        !Number.isFinite(video.currentTime)) return null;
    return {
      url: location.href,
      title: data?.title || document.title.replace(/ - YouTube$/, ''),
      playbackMetricsReady: true,
      mediaDurationSeconds: video.duration,
      positionSeconds: video.currentTime,
      isLive: false,
    };
  }
  if (store.current?.token === token && store.current.video === video) {
    if (store.current.ready && video.paused && !isAdvert()) return true;
    if (!store.current.finished) {
      store.current.checkMedia();
      return store.current.ready;
    }
    // A failed play is not a permanent failure of this document. YouTube can
    // deliver its media after an interrupted play request or the watchdog.
    if (video.paused && !isAdvert() && video.readyState >= 1 &&
        Number.isFinite(video.duration) && video.duration > 0 && !video.seeking) return true;
    if (!store.current.ready && Date.now() < store.current.retryAt) return false;
  }
  store.current?.finish(false);
  const originalMuted = typeof player?.isMuted === 'function' ? player.isMuted() : video.muted;
  let timer;
  let pauseTimer;
  let pauseAt = null;
  const expiresAt = Date.now() + 10000;
  let finished = false;
  const session = { token, video, ready: false, finished: false, retryAt: 0, finish, checkMedia };
  store.current = session;
  function finish(ready) {
    if (finished) return;
    finished = true;
    session.finished = true;
    session.retryAt = Date.now() + 1000;
    clearTimeout(timer);
    clearTimeout(pauseTimer);
    video.removeEventListener('playing', schedulePreparationPause);
    video.removeEventListener('loadedmetadata', onMediaReady);
    video.removeEventListener('canplay', onMediaReady);
    video.removeEventListener('seeked', onMediaReady);
    window.removeEventListener('pagehide', onCancelled);
    window.removeEventListener('yt-navigate-start', onCancelled);
    // Pause before restoring sound, including on Stop, rejection and timeout.
    player?.pauseVideo?.();
    video.pause();
    if (originalMuted) player?.mute?.();
    else player?.unMute?.();
    video.muted = originalMuted;
    session.ready = ready;
  }
  function schedulePreparationPause() {
    if (isAdvert()) return;
    // Playback or usable metadata can finish initialization. Give YouTube's
    // player transition a moment to settle before pausing and restoring sound.
    pauseAt ??= Date.now() + 250;
    pauseTimer ??= setTimeout(() => {
      pauseTimer = null;
      pauseAt = null;
      if (!isAdvert()) finish(true);
    }, 250);
  }
  function checkMedia() {
    // Hidden pages can defer their timers. The worker's existing polling must
    // also service these deadlines so readable media never waits for visibility.
    if (pauseAt != null && Date.now() >= pauseAt) {
      clearTimeout(pauseTimer);
      pauseTimer = null;
      pauseAt = null;
      if (!isAdvert()) finish(true);
    }
    if (!finished && Date.now() >= expiresAt) finish(false);
    if (!finished) onMediaReady();
  }
  function onCancelled() { finish(false); }
  function playMedia() {
    try {
      // Autoplay extensions can replace HTMLVideoElement.prototype.play and
      // reject even an explicitly requested muted preparation. Use the browser
      // media method for this short, user-requested initialization only.
      Promise.resolve(HTMLMediaElement.prototype.play.call(video)).then(() => {
        if (!finished) schedulePreparationPause();
        else if (store.current === session) video.pause();
      }, error => {
        // YouTube can replace the media source while its Play action starts.
        // Retry on the new media's readiness events rather than latching failure.
        if (error?.name !== 'AbortError') finish(false);
      });
    } catch { finish(false); }
  }
  function onMediaReady() {
    if (finished || pauseTimer != null) return;
    // HAVE_METADATA provides the actual media duration and restored position.
    // Waiting for buffered frames can stall forever even though time is readable.
    if (video.readyState >= 1 && Number.isFinite(video.duration) &&
        video.duration > 0 && !video.seeking) schedulePreparationPause();
    else if (video.paused) playMedia();
  }
  video.addEventListener('playing', schedulePreparationPause);
  video.addEventListener('loadedmetadata', onMediaReady);
  video.addEventListener('canplay', onMediaReady);
  video.addEventListener('seeked', onMediaReady);
  window.addEventListener('pagehide', onCancelled);
  window.addEventListener('yt-navigate-start', onCancelled);
  timer = setTimeout(() => finish(false), 10000);
  video.muted = true;
  try {
    // YouTube's Play action also applies its pending saved position. Starting
    // only the media element can leave the surrounding player uninitialized.
    player?.mute?.();
    if (typeof player?.playVideo === 'function') {
      player.playVideo();
      // A page extension can leave playVideo() ineffective on a cold player.
      // YouTube's control also initializes its source and saved position; a
      // native media play alone can leave the player unstarted for a long time.
      const playerState = player.getPlayerState?.();
      if (video.paused && video.readyState === 0 && (playerState === -1 || playerState === 5)) {
        player.querySelector?.('.ytp-play-button')?.click();
      }
      if (!video.paused && video.readyState >= 2) schedulePreparationPause();
    } else if (video.paused) document.querySelector('#movie_player .ytp-play-button')?.click();
    if (finished || pauseTimer != null) return session.ready;
    // The player API may initialize metadata while leaving the media paused.
    // Start the muted element too, then allow its source transitions to settle.
    playMedia();
    if (video.readyState >= 1) onMediaReady();
  } catch {
    finish(false);
  }
  return session.ready;
}

export function createSilentPlaybackPreparation() {
  let current = null;
  const execute = (session, operation) => chrome.scripting.executeScript({
    target: { tabId: session.tabId },
    // The player can be readable while unrelated page requests are pending.
    // Waiting for document_idle can outlast our script deadline and cancel
    // every start before it executes. Stop must bypass that gate as well.
    injectImmediately: true,
    world: 'MAIN',
    func: controlSilentPlayback,
    args: [session.videoId, session.token, operation],
  });
  async function runOperation(tabId, videoId, signal, operation) {
    if (signal.aborted) return false;
    current ??= { tabId, videoId, token: crypto.randomUUID() };
    const session = current;
    if (session.tabId !== tabId || session.videoId !== videoId) return false;
    let timer;
    let onAbort;
    let expired = false;
    let settled = false;
    try {
      const pending = execute(session, operation).then(result => {
        settled = true;
        if (expired || signal.aborted || current !== session) {
          void execute(session, 'stop').catch(() => {});
          return false;
        }
        return operation === 'metrics' ? result?.[0]?.result || null : result?.[0]?.result === true;
      }).catch(() => { settled = true; return false; });
      return await Promise.race([
        pending,
        new Promise(resolve => { timer = setTimeout(() => resolve(false), 2000); }),
        new Promise(resolve => {
          onAbort = () => resolve(false);
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]);
    } finally {
      expired = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (!settled && current === session) {
        current = null;
        void execute(session, 'stop').catch(() => {});
      }
    }
  }

  return {
    preparePlayback(tabId, videoId, signal) {
      return runOperation(tabId, videoId, signal, 'start');
    },
    async readMetrics(tabId, videoId, signal) {
      return await runOperation(tabId, videoId, signal, 'metrics') || null;
    },
    async stop() {
      const session = current;
      current = null;
      if (session) {
        let timer;
        try {
          await Promise.race([
            execute(session, 'stop').catch(() => {}),
            new Promise(resolve => { timer = setTimeout(resolve, 2000); }),
          ]);
        } finally { clearTimeout(timer); }
      }
    },
    replaceTabId(addedTabId, removedTabId) {
      if (current?.tabId === removedTabId) current.tabId = addedTabId;
    },
  };
}

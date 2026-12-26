import { derivePlaybackUpdate } from '../../background/playback/derive-update.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createYouTubePageController, shouldSendContentScriptReadySignal } from '../../content/youtube/page/controller.js';
import { createExtensionRuntimeBridge } from '../../content/youtube/page/runtime-bridge.js';
import { collectPageDetails } from '../../content/youtube/metadata/collect-page-details.js';
import { inferIsLiveNow } from '../../content/youtube/metadata/live-status.js';
import { RUNTIME_MESSAGE_TYPES } from '../../shared/messages.js';
import {
  FakeMutationObserver,
  createFakeVideo,
  installRuntimeTestDom,
  resetGlobals,
} from '../helpers/content-runtime-fixtures.js';

test('metric reads detect a broadcast ending despite retained initial live flags and an unchanged title', () => {
  const runtime = createYouTubePageController();
  try {
    installRuntimeTestDom();
    globalThis.document.scripts = [{ textContent: 'var ytInitialPlayerResponse = ' +
      JSON.stringify({
        videoDetails: { videoId: 'one', isLive: true, isLiveContent: true },
        microformat: { playerMicroformatRenderer: { liveBroadcastDetails: { isLiveNow: true } } },
      }) + ';' }];
    let endDate = null;
    const querySelector = globalThis.document.querySelector;
    globalThis.document.querySelector = selector => selector === 'meta[itemprop="endDate"]'
      ? { getAttribute: () => endDate }
      : querySelector(selector);
    runtime.bootstrap();
    let metrics;
    const read = () => installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
    );
    read();
    assert.equal(metrics.isLive, true);
    endDate = '2026-10-06T16:00:00Z';
    read();
    assert.equal(metrics.isLive, false);
    const update = derivePlaybackUpdate({ metricsPayload: metrics, record: { isLive: true },
      requestedUrl: metrics.url, currentTabUrl: metrics.url });
    assert.equal(update.remainingSeconds, 120);
    assert.equal(update.remainingSecondsStale, false);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

test('content runtime absorbs asynchronous sendMessage failures', async () => {
  const failure = new Error('Extension context invalidated');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = message => warnings.push(message);
  try {
    const bridge = createExtensionRuntimeBridge({
      dependencies: {},
      environment: {},
      getChrome: () => ({ runtime: { id: 'test', sendMessage: () => Promise.reject(failure) } }),
      getLocation: () => ({ href: 'https://www.youtube.com/watch?v=test' }),
    });
    assert.equal(bridge.sendExtensionMessage({ type: 'test' }, 'test message'), true);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(warnings, ['[TabSort] Sending test message: Extension context invalidated']);
  } finally {
    console.warn = originalWarn;
  }
});
test('shouldSendContentScriptReadySignal allows first-load, force-refresh, and URL-change signals', () => {
  assert.equal(
    shouldSendContentScriptReadySignal('https://www.youtube.com/watch?v=one', null),
    true,
  );
  assert.equal(
    shouldSendContentScriptReadySignal(
      'https://www.youtube.com/watch?v=one',
      'https://www.youtube.com/watch?v=one',
    ),
    false,
  );
  assert.equal(
    shouldSendContentScriptReadySignal(
      'https://www.youtube.com/watch?v=one',
      'https://www.youtube.com/watch?v=one',
      { force: true },
    ),
    true,
  );
  assert.equal(
    shouldSendContentScriptReadySignal(
      'https://www.youtube.com/watch?v=two',
      'https://www.youtube.com/watch?v=one',
    ),
    true,
  );
});

test(
  'content script session re-sends the content script ready event after yt-navigate-finish changes the page URL',
  () => {
    const runtime = createYouTubePageController();
    try {
      const { windowTarget, updatePage } = installRuntimeTestDom();

      runtime.bootstrap();

      const initialReadySignals = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.CONTENT_SCRIPT_READY,
      );
      assert.equal(initialReadySignals.length, 1);

      updatePage({
        href: 'https://www.youtube.com/watch?v=two',
        title: 'Video Two - YouTube',
        duration: 'PT3M0S',
      });
      windowTarget.dispatch('yt-navigate-finish');

      const readySignalsAfterNavigation = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.CONTENT_SCRIPT_READY,
      );
      assert.equal(readySignalsAfterNavigation.length, 2);

      const detailSignals = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PAGE_VIDEO_DETAILS,
      );
      assert.equal(detailSignals.at(-1)?.details?.url, 'https://www.youtube.com/watch?v=two');
    } finally {
      runtime.reset();
      resetGlobals();
    }
  },
);

test('content script session skips video collection work outside watch and shorts pages', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    dom.updatePage({
      href: 'https://www.youtube.com/',
      title: 'YouTube',
      duration: null,
    });

    runtime.bootstrap();

    const readySignals = installRuntimeTestDom.messages.filter(
      (message) => message?.type === RUNTIME_MESSAGE_TYPES.CONTENT_SCRIPT_READY,
    );
    const detailSignals = installRuntimeTestDom.messages.filter(
      (message) => message?.type === RUNTIME_MESSAGE_TYPES.PAGE_VIDEO_DETAILS,
    );
    const mediaReadySignals = installRuntimeTestDom.messages.filter(
      (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
    );

    assert.equal(readySignals.length, 1);
    assert.equal(detailSignals.length, 0);
    assert.equal(mediaReadySignals.length, 0);
    assert.equal(dom.getQuerySelectorAllCount(), 0);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

test(
  'content script waits for fresh media evidence before re-sending playback readiness on SPA navigation',
  () => {
    const runtime = createYouTubePageController();
    try {
      const { windowTarget, updatePage, video } = installRuntimeTestDom();

      runtime.bootstrap();

      const initialMediaReadySignals = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
      );
      assert.equal(initialMediaReadySignals.length, 1);

      updatePage({
        href: 'https://www.youtube.com/watch?v=two',
        title: 'Video Two - YouTube',
        duration: 'PT1M12S',
      });
      windowTarget.dispatch('yt-navigate-finish');

      const mediaReadyAfterNavigation = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
      );
      assert.equal(mediaReadyAfterNavigation.length, 1);

      video.currentSrc = 'blob:video-two';
      video.duration = 72;
      video.readyState = 3;
      video.dispatch('loadedmetadata');

      const mediaReadyAfterFreshVideo = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
      );
      assert.equal(mediaReadyAfterFreshVideo.length, 2);
    } finally {
      runtime.reset();
      resetGlobals();
    }
  },
);

test(
  'video metric collection self-resolves video readiness when ready events were missed',
  () => {
    const runtime = createYouTubePageController();
    try {
      const { video } = installRuntimeTestDom();
      video.readyState = 0;
      video.duration = NaN;

      runtime.bootstrap();

      const mediaReadyAfterBootstrap = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
      );
      assert.equal(mediaReadyAfterBootstrap.length, 0);

      video.readyState = 3;
      video.duration = 120;

      let response = null;
      installRuntimeTestDom.onMessageListener(
        { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS },
        {},
        (payload) => {
          response = payload;
        },
      );

      assert.equal(response?.playbackMetricsReady, true);

      const mediaReadyAfterMetricCollection = installRuntimeTestDom.messages.filter(
        (message) => message?.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
      );
      assert.equal(mediaReadyAfterMetricCollection.length, 0);
    } finally {
      runtime.reset();
      resetGlobals();
    }
  },
);

test(
  'video metric collection falls back to YouTube player duration for archived streams',
  () => {
    const runtime = createYouTubePageController();
    try {
      const { video, player, updatePage } = installRuntimeTestDom();
      updatePage({ href: 'https://www.youtube.com/watch?v=archive', title: 'Archive', duration: 'PT1H43M31S' });
      video.readyState = 3;
      video.duration = Infinity;
      video.currentTime = 0;
      player.duration = 6211;
      player.currentTime = 0;

      runtime.bootstrap();

      let response = null;
      installRuntimeTestDom.onMessageListener(
        { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS },
        {},
        (payload) => {
          response = payload;
        },
      );

      assert.equal(response?.playbackMetricsReady, true);
      assert.equal(response?.mediaDurationSeconds, 6211);
      assert.equal(response?.positionSeconds, 0);
    } finally {
      runtime.reset();
      resetGlobals();
    }
  },
);

test('matching player metadata resolves a loaded video with an inaccurate SEO duration', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    dom.updatePage({
      href: 'https://www.youtube.com/watch?v=Tffb5I8_xic',
      title: 'Acceleration is 100% inevitable - YouTube',
      duration: 'PT5M36S',
    });
    dom.video.duration = 340.641;
    dom.video.readyState = 4;
    dom.video.paused = true;
    // Content scripts read the embedded response from their isolated world.
    globalThis.document.scripts = [{ textContent: 'var ytInitialPlayerResponse = ' +
      JSON.stringify({ videoDetails: { videoId: 'Tffb5I8_xic', lengthSeconds: '341' } }) + ';' }];
    runtime.bootstrap();
    let response;
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {},
      (metrics) => { response = metrics; },
    );
    assert.equal(response.playbackMetricsReady, true);
    assert.equal(response.metadataDurationSeconds, 341);
    assert.equal(response.mediaDurationSeconds, 340.641);
    assert.equal(response.positionSeconds, 0);

    // A retained initial response must not validate the previous video's media.
    dom.updatePage({
      href: 'https://www.youtube.com/watch?v=next',
      title: 'Next - YouTube', duration: 'PT10M0S',
    });
    dom.windowTarget.dispatch('yt-navigate-finish');
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {},
      (metrics) => { response = metrics; },
    );
    assert.equal(response.playbackMetricsReady, false);
    assert.equal(response.metadataDurationSeconds, null);
    // Updated markup explicitly identifying the new video can supply its duration.
    const query = document.querySelector;
    document.querySelector = selector => selector === 'meta[itemprop="videoId"]'
      ? { content: 'next' } : query(selector);
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {},
      (metrics) => { response = metrics; },
    );
    assert.equal(response.metadataDurationSeconds, 600);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

test('page video details ignore zero-length YouTube player metadata', () => {
  const environment = {
    location: { href: 'https://www.youtube.com/watch?v=archive' },
    window: {
      ytInitialPlayerResponse: {
        videoDetails: {
          videoId: 'archive',
          title: 'Archived Stream',
          lengthSeconds: '0',
          isLive: false,
          isLiveContent: false,
        },
        playabilityStatus: {},
      },
    },
    document: {
      title: 'Archived Stream - YouTube',
      scripts: [],
      querySelector(selector) {
        if (selector === 'meta[itemprop="duration"]') {
          return { getAttribute: () => null };
        }
        return null;
      },
    },
  };

  const details = collectPageDetails({
    inferIsLiveNow,
    logContentError() {},
    environment,
  });

  assert.equal(details.durationSeconds, null);
  assert.equal(details.isLive, false);
});

test('content script session reset removes listeners before a second bootstrap', () => {
  const runtime = createYouTubePageController();
  try {
    const { getRuntimeMessageListenerCount, windowTarget } = installRuntimeTestDom();

    runtime.bootstrap();
    assert.equal(getRuntimeMessageListenerCount(), 1);
    assert.equal(windowTarget.listeners.size, 3);
    assert.equal(installRuntimeTestDom.messages.filter(
      (message) => message.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
    ).length, 1);

    runtime.reset();
    assert.equal(getRuntimeMessageListenerCount(), 0);
    assert.equal(windowTarget.listeners.size, 0);

    runtime.bootstrap();
    assert.equal(getRuntimeMessageListenerCount(), 1);
    assert.equal(windowTarget.listeners.size, 3);
    assert.equal(installRuntimeTestDom.messages.filter(
      (message) => message.type === RUNTIME_MESSAGE_TYPES.PLAYBACK_METRICS_READY,
    ).length, 2, 'full reset allows the same video to become ready again');
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

test('content script throttles video mount scans during mutation bursts', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    dom.replaceVideos([]);

    runtime.bootstrap();

    const scanCountAfterBootstrap = dom.getQuerySelectorAllCount();
    const observer = FakeMutationObserver.instances.find(
      (instance) => instance.target === dom.documentElement,
    );
    assert.ok(observer);

    const addedNode = {
      nodeType: 1,
      tagName: 'div',
      querySelector: (selector) => (selector === 'video' ? {} : null),
    };
    observer.callback([{ target: addedNode, addedNodes: [addedNode] }]);
    observer.callback([{ target: addedNode, addedNodes: [addedNode] }]);
    observer.callback([{ target: addedNode, addedNodes: [addedNode] }]);

    assert.equal(dom.getQuerySelectorAllCount(), scanCountAfterBootstrap);

    dom.replaceVideos([
      createFakeVideo({
        readyState: 3,
        duration: 120,
        currentSrc: 'blob:video-one',
      }),
    ]);
    dom.flushAnimationFrame();

    assert.equal(dom.getQuerySelectorAllCount(), scanCountAfterBootstrap + 1);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});


test('same-duration SPA navigation does not trust the previous video position', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    dom.video.currentTime = 100;
    runtime.bootstrap();
    dom.updatePage({ href: 'https://www.youtube.com/watch?v=two', title: 'Two', duration: 'PT2M0S' });
    dom.windowTarget.dispatch('yt-navigate-finish');
    let metrics;
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
    );
    const update = derivePlaybackUpdate({ metricsPayload: metrics,
      record: { url: metrics.url, playbackMetricsReady: false },
      requestedUrl: metrics.url, currentTabUrl: metrics.url });
    assert.equal(metrics.playbackMetricsReady, false);
    assert.equal(update.playbackMetricsReady, false);
    assert.equal(update.remainingSecondsStale, true);
    dom.video.currentTime = 0;
    dom.video.currentSrc = 'blob:video-two';
    dom.video.dispatch('loadeddata');
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
    );
    assert.equal(metrics.playbackMetricsReady, true);
  } finally { runtime.reset(); resetGlobals(); }
});

test('navigation completion preserves readiness established by an earlier metric read', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    runtime.bootstrap();
    dom.updatePage({ href: 'https://www.youtube.com/watch?v=two', title: 'Two', duration: 'PT2M0S' });
    const read = () => {
      let metrics;
      installRuntimeTestDom.onMessageListener(
        { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
      );
      return metrics;
    };
    // The URL changes before navigation finishes, while old media is still mounted.
    assert.equal(read().playbackMetricsReady, false);
    dom.video.currentSrc = 'blob:video-two';
    dom.video.currentTime = 10;
    assert.equal(read().playbackMetricsReady, true);

    dom.windowTarget.dispatch('yt-navigate-finish');
    for (let sample = 0; sample < 3; sample++) {
      const metrics = read();
      assert.equal(metrics.playbackMetricsReady, true);
      assert.equal(metrics.positionSeconds, 10);
    }
    assert.equal(installRuntimeTestDom.messages.filter(
      message => message.type === RUNTIME_MESSAGE_TYPES.CONTENT_SCRIPT_READY,
    ).length, 2);
  } finally { runtime.reset(); resetGlobals(); }
});

test('same-video URL parameter changes keep media readiness', () => {
  const runtime = createYouTubePageController();
  try {
    const dom = installRuntimeTestDom();
    runtime.bootstrap();
    dom.updatePage({ href: 'https://www.youtube.com/watch?v=one&list=playlist', title: 'One', duration: 'PT2M0S' });
    dom.windowTarget.dispatch('yt-navigate-finish');
    let metrics;
    installRuntimeTestDom.onMessageListener(
      { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
    );
    assert.equal(metrics.playbackMetricsReady, true);
  } finally { runtime.reset(); resetGlobals(); }
});

test('a preroll without page duration cannot supply the video duration or position', () => {
  const runtime = createYouTubePageController();
  try {
    const { player, video, updatePage } = installRuntimeTestDom();
    updatePage({ href: location.href, title: 'Video One', duration: null });
    let ad = true;
    player.classList = { contains: name => ad && name === 'ad-showing' };
    video.duration = 1;
    runtime.bootstrap();
    const read = () => {
      let metrics;
      installRuntimeTestDom.onMessageListener(
        { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
      );
      return metrics;
    };
    const preroll = read();
    assert.equal(preroll.playbackMetricsReady, false);
    assert.equal(preroll.mediaDurationSeconds, null);
    assert.equal(preroll.positionSeconds, null);
    ad = false;
    video.duration = 10;
    video.currentTime = 2;
    const content = read();
    assert.equal(content.playbackMetricsReady, true);
    assert.equal(content.mediaDurationSeconds, 10);
    assert.equal(content.positionSeconds, 2);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

test('a replacement player must establish readiness even on the same video URL', () => {
  const runtime = createYouTubePageController();
  try {
    const { replaceVideos, video } = installRuntimeTestDom();
    video.currentTime = 96;
    runtime.bootstrap();
    const read = () => {
      let metrics;
      installRuntimeTestDom.onMessageListener(
        { type: RUNTIME_MESSAGE_TYPES.COLLECT_VIDEO_METRICS }, {}, payload => { metrics = payload; },
      );
      return metrics;
    };
    assert.equal(read().playbackMetricsReady, true);
    const replacement = createFakeVideo();
    replaceVideos([replacement]);
    assert.equal(read().playbackMetricsReady, false);
    Object.assign(replacement, { readyState: 3, duration: 120, currentTime: 96 });
    assert.equal(read().playbackMetricsReady, true);
    replacement.readyState = 0;
    assert.equal(read().playbackMetricsReady, false);
  } finally {
    runtime.reset();
    resetGlobals();
  }
});

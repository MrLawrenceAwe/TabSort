import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getMutableTabRecord,
  getTabRecordsById,
  resetTrackedWindowStore,
  replaceAllTabRecords,
  setTabRecord,
} from '../../background/windows/tracked-window-store.js';
import {
  collectPlaybackMetrics,
  collectPlaybackMetricsBatch,
} from '../../background/playback/collect.js';
import { getWindowSnapshot } from '../../background/messaging/tab-commands.js';
import { reconcileTabRecord } from '../../background/tabs/reconcile-tab-record.js';
import { hasYouTubeVideoChanged } from '../../shared/youtube/urls.js';
import {
  ensureChromeApi,
  createChromeTabFixture,
  createTabRecordFixture,
  createPlaybackMetricsFixture,
  stubChromeTabGetSequence,
  stubChromeTabMetricPayload,
  stubArchivedStreamMetrics,
} from '../helpers/background-test-helpers.js';

ensureChromeApi({ tabs: true });

test('a stalled read expires and its late metrics cannot restore stale time', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({ 1: createTabRecordFixture(1, {
    remainingSecondsStale: false, videoDetails: { remainingSeconds: 100, durationSeconds: 120 },
  }) });
  stubChromeTabGetSequence([createChromeTabFixture(1)]);
  let resolveRead;
  chrome.tabs.sendMessage = () => new Promise(resolve => { resolveRead = resolve; });
  assert.equal(await collectPlaybackMetrics(1, { timeoutMs: 20 }), true);
  assert.equal(getTabRecordsById()[1].remainingSecondsStale, true);
  assert.equal(getTabRecordsById()[1].videoDetails.remainingSeconds, null);
  resolveRead(createPlaybackMetricsFixture());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getTabRecordsById()[1].videoDetails.remainingSeconds, null);
  chrome.tabs.query = async () => [createChromeTabFixture(1)];
  stubChromeTabMetricPayload(createPlaybackMetricsFixture({ positionSeconds: 110 }));
  const recovered = (await getWindowSnapshot({ windowId: 1 })).tabRecordsById[1];
  assert.equal(recovered.videoDetails.remainingSeconds, 10);
  assert.equal(recovered.needsPlaybackRead, false);
});

test('an expired read cannot start a late missing-receiver injection', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({ 1: createTabRecordFixture(1) });
  stubChromeTabGetSequence([createChromeTabFixture(1)]);
  let rejectRead;
  chrome.tabs.sendMessage = () => new Promise((_resolve, reject) => { rejectRead = reject; });
  let injections = 0;
  chrome.scripting = { executeScript: async () => { injections += 1; } };
  await collectPlaybackMetrics(1, { timeoutMs: 20 });
  rejectRead(new Error('Receiving end does not exist'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(injections, 0);
});

test('a stalled reinjection expires without retrying after it finishes late', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({ 1: createTabRecordFixture(1) });
  stubChromeTabGetSequence([createChromeTabFixture(1)]);
  let messages = 0;
  chrome.tabs.sendMessage = async () => { messages += 1; throw new Error('Receiving end does not exist'); };
  let resolveInjection;
  chrome.scripting = { executeScript: () => new Promise(resolve => { resolveInjection = resolve; }) };
  await collectPlaybackMetrics(1, { timeoutMs: 20 });
  resolveInjection();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(messages, 1);
});

test('an expired read does not invalidate a successor video', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({ 1: createTabRecordFixture(1) });
  stubChromeTabGetSequence([
    createChromeTabFixture(1), createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=next' }),
  ]);
  chrome.tabs.sendMessage = () => {
    setTabRecord(1, createTabRecordFixture(1, {
      url: 'https://www.youtube.com/watch?v=next', remainingSecondsStale: false,
      videoDetails: { remainingSeconds: 60, durationSeconds: 100 },
    }));
    return new Promise(() => {});
  };
  assert.equal(await collectPlaybackMetrics(1, { timeoutMs: 20 }), false);
  assert.equal(getTabRecordsById()[1].videoDetails.remainingSeconds, 60);
});

test(
  'collectPlaybackMetrics applies updates to the latest record object after async boundaries',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    const initialRecord = createTabRecordFixture(1, { contentScriptReady: false });
    replaceAllTabRecords({ 1: initialRecord });

    stubChromeTabGetSequence([createChromeTabFixture(1)], { async: true });
    stubChromeTabMetricPayload(createPlaybackMetricsFixture({ tabId: 1 }), { async: true });

    const collectPromise = collectPlaybackMetrics(1);

    const replacementRecord = createTabRecordFixture(1, { contentScriptReady: false });
    replaceAllTabRecords({ 1: replacementRecord });

    const storedReplacement = getMutableTabRecord(1);

    await collectPromise;

    assert.equal(getMutableTabRecord(1), storedReplacement);
    assert.notEqual(storedReplacement, replacementRecord);
    assert.equal(storedReplacement.contentScriptReady, true);
    assert.equal(storedReplacement.videoDetails.durationSeconds, 120);
    assert.equal(storedReplacement.videoDetails.remainingSeconds, 100);
    assert.equal(storedReplacement.remainingSecondsStale, false);
  },
);

test(
  'collectPlaybackMetrics updates the stored URL when collected metrics come from a new watch page',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=old',
        videoDetails: { title: 'Old Video', remainingSeconds: 45, durationSeconds: 120 },
        remainingSecondsStale: false,
        contentScriptReady: false,
      }),
    });

    stubChromeTabGetSequence([createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=new' })]);
    stubChromeTabMetricPayload(
      createPlaybackMetricsFixture({
        title: 'New Video',
        url: 'https://www.youtube.com/watch?v=new',
        metadataDurationSeconds: 400,
        positionSeconds: 10,
      }),
    );

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.url, 'https://www.youtube.com/watch?v=new');
    assert.equal(record.videoDetails.title, 'New Video');
    assert.equal(record.videoDetails.durationSeconds, 400);
    assert.equal(record.videoDetails.remainingSeconds, 390);
    assert.equal(record.remainingSecondsStale, false);
  },
);

test('new video metrics without metadata cannot inherit the previous video duration', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({ 1: createTabRecordFixture(1, {
    url: 'https://www.youtube.com/shorts/old',
    videoDetails: { title: 'Old', durationSeconds: 120, remainingSeconds: 90 },
    remainingSecondsStale: false,
  }) });
  const url = 'https://www.youtube.com/shorts/new';
  const tab = createChromeTabFixture(1, { url });
  stubChromeTabGetSequence([tab]);
  stubChromeTabMetricPayload(createPlaybackMetricsFixture({
    url, title: 'New', metadataDurationSeconds: null, mediaDurationSeconds: 60, positionSeconds: 10,
  }));

  await collectPlaybackMetrics(1);
  // Reconciliation runs after the read has updated the record URL.
  const previous = getTabRecordsById()[1];
  setTabRecord(1, reconcileTabRecord(tab, previous, 'loaded', {
    videoChanged: hasYouTubeVideoChanged(previous.url, url),
  }));
  await collectPlaybackMetrics(1);

  const record = getTabRecordsById()[1];
  assert.equal(record.url, url);
  assert.equal(record.videoDetails.durationSeconds, 60);
  assert.equal(record.videoDetails.remainingSeconds, 50);
  assert.equal(record.playbackMetricsReady, true);
  assert.equal(record.remainingSecondsStale, false);
});

test(
  'collectPlaybackMetrics ignores async metric payloads that no longer match the tracked URL',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=old',
        contentScriptReady: false,
        playbackMetricsReady: false,
        videoDetails: null,
      }),
    });

    stubChromeTabGetSequence([
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=old' }),
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=new' }),
    ], { async: true });
    stubChromeTabMetricPayload(
      createPlaybackMetricsFixture({
        title: 'Old Video',
        url: 'https://www.youtube.com/watch?v=old',
      }),
      { async: true },
    );

    const collectPromise = collectPlaybackMetrics(1);

    setTabRecord(1, createTabRecordFixture(1, {
      url: 'https://www.youtube.com/watch?v=new',
      contentScriptReady: false,
      playbackMetricsReady: false,
      videoDetails: null,
      remainingSecondsStale: true,
    }));

    await collectPromise;

    const record = getTabRecordsById()[1];
    assert.equal(record.url, 'https://www.youtube.com/watch?v=new');
    assert.equal(record.videoDetails, null);
    assert.equal(record.contentScriptReady, false);
    assert.equal(record.playbackMetricsReady, false);
    assert.equal(record.remainingSecondsStale, true);
  },
);

test(
  'collectPlaybackMetrics leaves auto-prepared time intact once Chrome has discarded the tab',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        hasAutoPreparedTime: true,
        videoDetails: { title: 'Prepared Video', remainingSeconds: 45, durationSeconds: 120 },
        remainingSecondsStale: false,
      }),
    });

    stubChromeTabGetSequence([createChromeTabFixture(1, { discarded: true })]);
    let messageCount = 0;
    globalThis.chrome.tabs.sendMessage = () => { messageCount += 1; };

    const changed = await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(changed, false);
    assert.equal(messageCount, 0);
    assert.equal(record.hasAutoPreparedTime, true);
    assert.equal(record.videoDetails.remainingSeconds, 45);
    assert.equal(record.remainingSecondsStale, false);
  },
);

test(
  'collectPlaybackMetrics keeps remaining time stale until the current page reports media ready',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=new',
        contentScriptReady: true,
        playbackMetricsReady: false,
        videoDetails: { title: 'New Video', remainingSeconds: null, durationSeconds: null },
        remainingSecondsStale: true,
      }),
    });

    stubChromeTabGetSequence([createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=new' })]);
    stubChromeTabMetricPayload(
      createPlaybackMetricsFixture({
        title: 'New Video',
        url: 'https://www.youtube.com/watch?v=new',
        playbackMetricsReady: false,
        metadataDurationSeconds: 400,
        positionSeconds: 10,
      }),
    );

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, false);
    assert.equal(typeof record.metricsWaitStartedAt, 'number');
    assert.equal(record.videoDetails.durationSeconds, 400);
    assert.equal(record.videoDetails.remainingSeconds, 400);
    assert.equal(record.remainingSecondsStale, true);
  },
);

test(
  'collectPlaybackMetrics self-resolves when playback metrics expose a ready video',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=archive',
        contentScriptReady: true,
        playbackMetricsReady: false,
        videoDetails: { title: 'Archived Stream', remainingSeconds: null, durationSeconds: null },
        remainingSecondsStale: true,
      }),
    });

    stubArchivedStreamMetrics({ url: 'https://www.youtube.com/watch?v=archive' });

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, true);
    assert.equal(record.metricsWaitStartedAt, null);
    assert.equal(record.videoDetails.durationSeconds, 6211);
    assert.equal(record.videoDetails.remainingSeconds, 6211);
    assert.equal(record.remainingSecondsStale, false);
  },
);

test(
  'collectPlaybackMetrics ignores stale zero recorded length for archived streams',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=archive',
        contentScriptReady: true,
        playbackMetricsReady: false,
        videoDetails: { title: 'Archived Stream', remainingSeconds: null, durationSeconds: 0 },
        remainingSecondsStale: true,
      }),
    });

    stubArchivedStreamMetrics({ url: 'https://www.youtube.com/watch?v=archive' });

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, true);
    assert.equal(record.videoDetails.durationSeconds, 6211);
    assert.equal(record.videoDetails.remainingSeconds, 6211);
    assert.equal(record.remainingSecondsStale, false);
  },
);

test(
  'collectPlaybackMetrics ignores zero playback duration when no valid length exists',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=archive',
        contentScriptReady: true,
        playbackMetricsReady: false,
        videoDetails: { title: 'Archived Stream', remainingSeconds: null, durationSeconds: 0 },
        remainingSecondsStale: true,
      }),
    });

    stubArchivedStreamMetrics({
      url: 'https://www.youtube.com/watch?v=archive',
      metrics: { playbackMetricsReady: false, mediaDurationSeconds: 0, positionSeconds: 0 },
    });

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, false);
    assert.equal(record.videoDetails.durationSeconds, null);
    assert.equal(record.videoDetails.remainingSeconds, null);
    assert.equal(record.remainingSecondsStale, true);
  },
);

test(
  'collectPlaybackMetrics does not treat missing current time as playback evidence',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=archive',
        contentScriptReady: true,
        playbackMetricsReady: false,
        videoDetails: { title: 'Archived Stream', remainingSeconds: null, durationSeconds: null },
        remainingSecondsStale: true,
      }),
    });

    stubArchivedStreamMetrics({
      url: 'https://www.youtube.com/watch?v=archive',
      metrics: { playbackMetricsReady: false, mediaDurationSeconds: 6211, positionSeconds: null },
    });

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, false);
    assert.equal(record.videoDetails.durationSeconds, 6211);
    assert.equal(record.videoDetails.remainingSeconds, 6211);
    assert.equal(record.remainingSecondsStale, true);
  },
);

test(
  'collectPlaybackMetrics keeps remaining time stale when page metadata and video duration disagree',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        url: 'https://www.youtube.com/watch?v=previous',
        contentScriptReady: true,
        playbackMetricsReady: true,
        videoDetails: {
          title: 'OpenAI vs. Anthropic\'s Direct Faceoff + Future of Agents - With Aaron Levie',
          remainingSeconds: 3364,
          durationSeconds: 3364,
        },
        remainingSecondsStale: false,
      }),
    });

    stubChromeTabGetSequence([createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=previous' })]);
    stubChromeTabMetricPayload(
      createPlaybackMetricsFixture({
        title: 'OpenAI vs. Anthropic\'s Direct Faceoff + Future of Agents - With Aaron Levie',
        url: 'https://www.youtube.com/watch?v=previous',
        metadataDurationSeconds: null,
        mediaDurationSeconds: 72,
        positionSeconds: 72,
      }),
    );

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(record.contentScriptReady, true);
    assert.equal(record.playbackMetricsReady, false);
    assert.equal(typeof record.metricsWaitStartedAt, 'number');
    assert.equal(record.videoDetails.durationSeconds, 3364);
    assert.equal(record.videoDetails.remainingSeconds, 3364);
    assert.equal(record.remainingSecondsStale, true);
  },
);

test(
  'collectPlaybackMetricsBatch recomputes and broadcasts once for multiple updates',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1),
      2: createTabRecordFixture(2),
      3: createTabRecordFixture(3),
    });

    globalThis.chrome.tabs.get = async tabId => ({
        id: tabId,
        windowId: 1,
        url: `https://www.youtube.com/watch?v=${tabId}`,
        active: false,
        hidden: false,
      });
    globalThis.chrome.tabs.sendMessage = async tabId => ({
        title: `Video ${tabId}`,
        url: `https://www.youtube.com/watch?v=${tabId}`,
        playbackMetricsReady: true,
        metadataDurationSeconds: 120,
        positionSeconds: tabId * 10,
        isLive: false,
      });

    let broadcastCount = 0;
    globalThis.chrome.runtime.sendMessage = async () => {
      broadcastCount += 1;
    };

    const changed = await collectPlaybackMetricsBatch([1, 2, 3], { concurrency: 2 });

    assert.equal(changed, true);
    assert.equal(broadcastCount, 1);
    assert.equal(getTabRecordsById()[1].videoDetails.remainingSeconds, 110);
    assert.equal(getTabRecordsById()[2].videoDetails.remainingSeconds, 100);
    assert.equal(getTabRecordsById()[3].videoDetails.remainingSeconds, 90);
  },
);

test(
  'collectPlaybackMetrics reinjects the bundled YouTube runtime when no receiver is available',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        contentScriptReady: false,
        playbackMetricsReady: false,
        videoDetails: null,
      }),
    });

    stubChromeTabGetSequence([
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=1' }),
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=1' }),
    ]);

    const injected = [];
    globalThis.chrome.scripting = {
      async executeScript(options) {
        injected.push(options);
      },
    };

    let sendCount = 0;
    globalThis.chrome.tabs.sendMessage = async () => {
      sendCount += 1;
      if (sendCount === 1) {
        throw new Error(
          'Could not establish connection. Receiving end does not exist.',
        );
      }
      return createPlaybackMetricsFixture({ tabId: 1 });
    };

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(sendCount, 2);
    assert.deepEqual(injected, [
      {
        target: { tabId: 1 },
        files: ['dist/content-runtime.js'],
      },
    ]);
    assert.equal(record.videoDetails.remainingSeconds, 100);
    assert.equal(record.remainingSecondsStale, false);
  },
);

test(
  'collectPlaybackMetrics waits for the injected runtime before giving up on missing receivers',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        contentScriptReady: false,
        playbackMetricsReady: false,
        videoDetails: null,
      }),
    });

    stubChromeTabGetSequence([
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=1' }),
      createChromeTabFixture(1, { url: 'https://www.youtube.com/watch?v=1' }),
    ]);

    globalThis.chrome.scripting = {
      async executeScript() {},
    };

    let sendCount = 0;
    globalThis.chrome.tabs.sendMessage = async () => {
      sendCount += 1;
      if (sendCount < 3) {
        throw new Error(
          'Could not establish connection. Receiving end does not exist.',
        );
      }
      return createPlaybackMetricsFixture({ tabId: 1 });
    };

    await collectPlaybackMetrics(1);

    const record = getTabRecordsById()[1];
    assert.equal(sendCount, 3);
    assert.equal(record.videoDetails.remainingSeconds, 100);
    assert.equal(record.remainingSecondsStale, false);
  },
);

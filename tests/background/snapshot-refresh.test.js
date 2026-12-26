import assert from 'node:assert/strict';
import test from 'node:test';

import { getWindowSnapshot, handleOrganiseTabs } from '../../background/messaging/tab-commands.js';
import {
  getTabRecordsById,
  resetTrackedWindowStore,
  replaceAllTabRecords,
} from '../../background/windows/tracked-window-store.js';
import {
  ensureChromeApi,
  createChromeTabFixture,
  createTabRecordFixture,
  stubChromeTabQuery,
  stubChromeTabGet,
} from '../helpers/background-test-helpers.js';

ensureChromeApi({ tabs: true });

test('snapshot waits are bounded and share a batch while renderers are stalled', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = Array.from({ length: 12 }, (_, index) => createChromeTabFixture(index + 1));
  replaceAllTabRecords(Object.fromEntries(tabs.map(tab => [tab.id,
    createTabRecordFixture(tab.id, { isLive: true, remainingSecondsStale: false }),
  ])));
  stubChromeTabQuery(tabs);
  chrome.tabs.get = async id => tabs.find(tab => tab.id === id);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const reads = [];
  chrome.tabs.sendMessage = async id => {
    reads.push(id);
    await gate;
    return { url: tabs[id - 1].url, isLive: false, playbackMetricsReady: true,
      metadataDurationSeconds: 120, mediaDurationSeconds: 120,
      positionSeconds: 20 };
  };
  let deadline;
  try {
    const snapshots = await Promise.race([
      Promise.all([getWindowSnapshot({ windowId: 1 }), getWindowSnapshot({ windowId: 1 })]),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Snapshots waited for stalled renderers')), 1000);
      }),
    ]);
    // Concurrent reconciliation can supersede one caller. A subsequent request
    // must still return a full snapshot without starting a second batch.
    assert.ok(snapshots.some(snapshot => snapshot.trackedTabOrder?.length === 12));
    const next = await getWindowSnapshot({ windowId: 1 });
    assert.equal(next.trackedTabOrder.length, 12);
    assert.equal(reads.length, 4);
  } finally {
    clearTimeout(deadline);
    release();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(reads.length, 12);
  assert.equal(getTabRecordsById()[12].videoDetails.remainingSeconds, 100);
});

test('an ended live tab becomes sortable on the next snapshot without navigation', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const tab = createChromeTabFixture(1);
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { isLive: true, remainingSecondsStale: false }),
  });
  stubChromeTabQuery([tab]);
  globalThis.chrome.tabs.get = async () => tab;
  const refreshed = [];
  globalThis.chrome.tabs.sendMessage = async id => {
    refreshed.push(id);
    return {
      url: tab.url, isLive: false, playbackMetricsReady: true,
      metadataDurationSeconds: 120, mediaDurationSeconds: 120,
      positionSeconds: 20,
    };
  };
  const snapshot = await getWindowSnapshot({ windowId: 1 });
  assert.deepEqual(refreshed, [1]);
  assert.equal(snapshot.tabRecordsById[1].isLive, false);
  assert.equal(snapshot.tabRecordsById[1].videoDetails.remainingSeconds, 100);
  assert.equal(snapshot.sortSummary.readyCount, 1);
});

test(
  'getWindowSnapshot refreshes ready awake tabs as well as pending readings',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore({ windowId: 1 });
    const now = Date.now();
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        isActive: true,
        contentScriptReady: true,
        playbackMetricsReady: false,
        metricsWaitStartedAt: now,
        remainingSecondsStale: true,
      }),
      2: createTabRecordFixture(2, {
        videoDetails: { title: 'Video 2', remainingSeconds: 90, durationSeconds: 120 },
        remainingSecondsStale: false,
      }),
    });

    stubChromeTabQuery([createChromeTabFixture(1, { active: true }), createChromeTabFixture(2)]);
    globalThis.chrome.tabs.get = async tabId => ({
        id: tabId,
        windowId: 1,
        url: `https://www.youtube.com/watch?v=${tabId}`,
        active: tabId === 1,
        hidden: false,
      });

    const refreshedTabIds = [];
    globalThis.chrome.tabs.sendMessage = async tabId => {
      refreshedTabIds.push(tabId);
      return {
        title: `Video ${tabId}`,
        url: `https://www.youtube.com/watch?v=${tabId}`,
        playbackMetricsReady: true,
        metadataDurationSeconds: 120,
        positionSeconds: 20,
        isLive: false,
      };
    };

    const snapshot = await getWindowSnapshot({ windowId: 1 });

    assert.deepEqual(refreshedTabIds, [1, 2]);
    assert.equal(snapshot.tabRecordsById[1].videoDetails.remainingSeconds, 100);
    assert.equal(snapshot.tabRecordsById[2].videoDetails.remainingSeconds, 100);

    globalThis.chrome.tabs.sendMessage = async tabId => ({
      url: `https://www.youtube.com/watch?v=${tabId}`,
      playbackMetricsReady: true, metadataDurationSeconds: 120,
      mediaDurationSeconds: 120, positionSeconds: 100, playbackRate: 2, isLive: false,
    });
    const afterSeekAndSpeedChange = await getWindowSnapshot({ windowId: 1 });
    assert.equal(afterSeekAndSpeedChange.tabRecordsById[2].videoDetails.remainingSeconds, 20);
  },
);

test(
  'getWindowSnapshot probes active stale tabs even after reload guidance appears',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore({ windowId: 1 });
    replaceAllTabRecords({
      1: createTabRecordFixture(1, {
        isActive: true,
        contentScriptReady: false,
        playbackMetricsReady: false,
        transitionStartedAt: Date.now() - 10_000,
        metricsWaitStartedAt: null,
        remainingSecondsStale: true,
        videoDetails: null,
      }),
    });

    stubChromeTabQuery([
      createChromeTabFixture(1, {
        url: 'https://www.youtube.com/watch?v=archive',
        active: true,
      }),
    ]);
    stubChromeTabGet(createChromeTabFixture(1, {
      url: 'https://www.youtube.com/watch?v=archive',
      active: true,
    }));

    const refreshedTabIds = [];
    globalThis.chrome.tabs.sendMessage = async tabId => {
      refreshedTabIds.push(tabId);
      return {
        title: 'Archived Stream',
        url: 'https://www.youtube.com/watch?v=archive',
        playbackMetricsReady: true,
        metadataDurationSeconds: null,
        mediaDurationSeconds: 6211,
        positionSeconds: 0,
        isLive: false,
      };
    };

    const snapshot = await getWindowSnapshot({ windowId: 1 });

    assert.deepEqual(refreshedTabIds, [1]);
    assert.equal(snapshot.tabRecordsById[1].playbackMetricsReady, true);
    assert.equal(snapshot.tabRecordsById[1].videoDetails.remainingSeconds, 6211);
    assert.equal(snapshot.tabRecordsById[1].remainingSecondsStale, false);
  },
);

test('organising refreshes playback before deciding the order', { concurrency: false }, async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = [createChromeTabFixture(1), createChromeTabFixture(2)];
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { index: 0, remainingSecondsStale: false,
      videoDetails: { remainingSeconds: 20, durationSeconds: 120 } }),
    2: createTabRecordFixture(2, { index: 1, remainingSecondsStale: false,
      videoDetails: { remainingSeconds: 100, durationSeconds: 120 } }),
  });
  stubChromeTabQuery(tabs);
  globalThis.chrome.tabs.get = async id => tabs.find(tab => tab.id === id);
  globalThis.chrome.tabs.sendMessage = async id => ({
    url: tabs[id - 1].url, playbackMetricsReady: true, isLive: false,
    metadataDurationSeconds: 120, mediaDurationSeconds: 120,
    positionSeconds: id === 1 ? 0 : 110,
  });
  const moves = [];
  globalThis.chrome.tabs.move = async ids => { moves.push(ids); };
  assert.equal((await handleOrganiseTabs({ windowId: 1 })).ok, true);
  assert.deepEqual(moves, [[2, 1]]);
});

test('returning to a window reads already loaded background videos again', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = [createChromeTabFixture(1), createChromeTabFixture(2)];
  stubChromeTabQuery(tabs);
  chrome.tabs.get = async id => tabs[id - 1];
  chrome.tabs.sendMessage = async id => ({
    url: tabs[id - 1].url, playbackMetricsReady: true, mediaDurationSeconds: 120, positionSeconds: 10,
  });
  replaceAllTabRecords(Object.fromEntries(tabs.map(tab => [tab.id, createTabRecordFixture(tab.id, {
    videoDetails: { remainingSeconds: 110 }, remainingSecondsStale: false,
  })])));
  assert.equal((await getWindowSnapshot({ windowId: 1 })).sortSummary.readyCount, 2);
  stubChromeTabQuery([createChromeTabFixture(3, { windowId: 2, url: 'https://example.org/' })]);
  await getWindowSnapshot({ windowId: 2 });
  stubChromeTabQuery(tabs);
  assert.equal((await getWindowSnapshot({ windowId: 1 })).sortSummary.readyCount, 2);
});

test('snapshot uses saved site grouping when deciding whether organising would move tabs', async t => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = [createChromeTabFixture(1), createChromeTabFixture(2)];
  stubChromeTabQuery([...tabs, ...['a', 'b', 'a'].map((host, index) =>
    createChromeTabFixture(index + 3, { url: `https://${host}.example/` }))]);
  replaceAllTabRecords(Object.fromEntries(tabs.map(tab => [tab.id, createTabRecordFixture(tab.id, {
    videoDetails: { remainingSeconds: 110 }, remainingSecondsStale: false,
  })])));
  chrome.tabs.get = async id => tabs[id - 1];
  chrome.tabs.sendMessage = async id => ({
    url: tabs[id - 1].url, playbackMetricsReady: true, mediaDurationSeconds: 120, positionSeconds: 10,
  });
  const storage = chrome.storage;
  t.after(() => { chrome.storage = storage; });
  for (const enabled of [true, false]) {
    chrome.storage = { local: { get: async () => ({ groupOtherTabsBySite: enabled }) } };
    const snapshot = await getWindowSnapshot({ windowId: 1 });
    assert.equal(snapshot.sortSummary.readyCount, 2);
    assert.equal(snapshot.sortSummary.tabOrderMatchesPlan, !enabled);
    assert.equal(snapshot.isYouTubeLayoutOrganised, !enabled);
  }
});

test('slow unready tabs cannot block refreshing ready tabs before organising', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = Array.from({ length: 6 }, (_, i) => createChromeTabFixture(i + 1));
  replaceAllTabRecords(Object.fromEntries(tabs.map(({ id }) => [id, createTabRecordFixture(id,
    id <= 4 ? { needsPlaybackRead: true, remainingSecondsStale: true }
      : { remainingSecondsStale: false, videoDetails: { remainingSeconds: id, durationSeconds: 120 } },
  )])));
  stubChromeTabQuery(tabs);
  chrome.tabs.get = async id => tabs[id - 1];
  const { promise, resolve } = Promise.withResolvers();
  chrome.tabs.sendMessage = async id => {
    if (id <= 4) await promise;
    return { url: tabs[id - 1].url, isLive: false, playbackMetricsReady: id > 4,
      mediaDurationSeconds: 120, positionSeconds: id };
  };
  const moves = [];
  chrome.tabs.move = async ids => moves.push(ids);
  try {
    const result = await handleOrganiseTabs({ windowId: 1 });
    assert.equal(result.ok, true);
    assert.deepEqual(moves, [[6, 5, 1, 2, 3, 4]]);
  } finally {
    resolve();
    await new Promise(done => setImmediate(done));
  }
});

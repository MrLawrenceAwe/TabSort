import assert from 'node:assert/strict';
import test from 'node:test';

import { TAB_LOAD_STATES } from '../../shared/tabs/constants.js';
import {
  getTabRecordsById,
  getTrackedWindowId,
  resetTrackedWindowStore,
  replaceAllTabRecords,
} from '../../background/windows/tracked-window-store.js';
import {
  getWindowSnapshot,
  handleOrganiseTabs,
  activateTab,
  reloadTab,
} from '../../background/messaging/tab-commands.js';
import { setPreparationWindowId } from '../../background/auto-preparation/state.js';
import { reconcileWindowTabRecords } from '../../background/tabs/reconcile-window.js';
import {
  ensureChromeApi,
  createChromeTabFixture,
  createTabRecordFixture,
  setTrackedSortState,
} from '../helpers/background-test-helpers.js';

ensureChromeApi({ tabs: true });

test('reloadTab does not mutate record state when chrome.tabs.reload fails', { concurrency: false }, async () => {
  resetTrackedWindowStore();
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { videoDetails: { remainingSeconds: 100 }, remainingSecondsStale: false }),
  });
  const before = JSON.parse(JSON.stringify(getTabRecordsById()[1]));

  globalThis.chrome.tabs.reload = async () => {
    throw new Error('reload failed');
  };

  const result = await reloadTab({ tabId: 1, windowId: 1 });

  assert.deepEqual(getTabRecordsById()[1], before);
  assert.deepEqual(result, { ok: false, error: 'reloadFailed', tabId: 1 });
});

test('reloadTab marks record loading only after successful reload call', { concurrency: false }, async () => {
  resetTrackedWindowStore();
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { videoDetails: { remainingSeconds: 100 }, remainingSecondsStale: false }),
  });

  globalThis.chrome.tabs.reload = async () => {};

  const result = await reloadTab({ tabId: 1, windowId: 1 });

  const record = getTabRecordsById()[1];
  assert.equal(record.loadState, TAB_LOAD_STATES.LOADING);
  assert.equal(record.contentScriptReady, false);
  assert.equal(record.remainingSecondsStale, true);
  assert.equal(record.videoDetails.remainingSeconds, null);
  assert.equal(typeof record.loadingStartedAt, 'number');
  assert.equal(record.loadedAt, null);
  assert.deepEqual(result, { ok: true, tabId: 1 });
});

test('tab actions reject records outside the popup window', { concurrency: false }, async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { windowId: 1 }),
  });
  globalThis.chrome.tabs.update = async () => {
    throw new Error('should not update a mismatched tab');
  };

  const result = await activateTab({ tabId: 1, windowId: 2 });

  assert.deepEqual(result, { ok: false, error: 'windowMismatch' });
});

test('activateTab returns a structured success result', { concurrency: false }, async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({
    1: createTabRecordFixture(1, { windowId: 1 }),
  });
  globalThis.chrome.tabs.update = async () => {};

  const result = await activateTab({ tabId: 1, windowId: 1 });

  assert.deepEqual(result, { ok: true, tabId: 1 });
});

test('getWindowSnapshot does not replace the tracked target with the preparation progress window', { concurrency: false }, async () => {
  resetTrackedWindowStore({ windowId: 1 });
  setPreparationWindowId(2);
  globalThis.chrome.tabs.query = async () => {
    throw new Error('the progress window must not be queried');
  };

  const result = await getWindowSnapshot({ windowId: 2 });

  assert.deepEqual(result, { ok: false, error: 'progressWindow', windowId: 2 });
  assert.equal(getTrackedWindowId(), 1);
  setPreparationWindowId(null);
});

test('handleOrganiseTabs refreshes a newly targeted window before deriving its sort', { concurrency: false }, async () => {
  resetTrackedWindowStore({ windowId: 1 });
  replaceAllTabRecords({
    1: createTabRecordFixture(1, {
      videoDetails: { remainingSeconds: 120 },
      remainingSecondsStale: false,
    }),
    2: createTabRecordFixture(2, {
      videoDetails: { remainingSeconds: 60 },
      remainingSecondsStale: false,
    }),
  });
  setTrackedSortState({ targetVideoTabOrder: [2, 1] });

  const queriedWindowIds = [];
  globalThis.chrome.tabs.query = async query => {
    queriedWindowIds.push(query.windowId);
    return [
      createChromeTabFixture(10, { windowId: 2, index: 0 }),
      createChromeTabFixture(11, { windowId: 2, index: 1 }),
    ];
  };
  const movedTabIds = [];
  globalThis.chrome.tabs.move = async (tabId) => {
    movedTabIds.push(tabId);
  };

  const result = await handleOrganiseTabs({ windowId: 2 });

  assert.deepEqual(result, {
    ok: true,
    orderChanged: false,
    skippedReason: 'notEnoughReadyTabs',
  });
  assert.deepEqual(movedTabIds, []);
  assert.deepEqual(queriedWindowIds, [2, 2]);
  assert.equal(getTrackedWindowId(), 2);
  assert.deepEqual(Object.keys(getTabRecordsById()).map(Number), [10, 11]);
});

test(
  'getWindowSnapshot does not return another window when its reconciliation is superseded',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore({ windowId: 1 });
    const queryCallbacks = new Map();
    globalThis.chrome.tabs.query = query =>
      new Promise(resolve => { queryCallbacks.set(query.windowId, resolve); });

    const requestForWindow1 = getWindowSnapshot({ windowId: 1 });
    await Promise.resolve();
    const requestForWindow2 = getWindowSnapshot({ windowId: 2 });
    await Promise.resolve();

    queryCallbacks.get(2)([
      createChromeTabFixture(20, {
        windowId: 2,
        discarded: true,
      }),
    ]);
    const window2Snapshot = await requestForWindow2;
    queryCallbacks.get(1)([
      createChromeTabFixture(10, {
        windowId: 1,
        discarded: true,
      }),
    ]);
    const window1Response = await requestForWindow1;

    assert.deepEqual(Object.keys(window2Snapshot.tabRecordsById), ['20']);
    assert.deepEqual(window1Response, {
      ok: false,
      error: 'superseded',
      windowId: 1,
    });
  },
);

test(
  'handleOrganiseTabs does not sort with another window state when reconciliation is superseded',
  { concurrency: false },
  async () => {
    resetTrackedWindowStore({ windowId: 1 });
    const queryCallbacks = new Map();
    globalThis.chrome.tabs.query = query =>
      new Promise(resolve => { queryCallbacks.set(query.windowId, resolve); });
    const movedTabIds = [];
    globalThis.chrome.tabs.move = async (tabId) => {
      movedTabIds.push(tabId);
    };

    const sortWindow1 = handleOrganiseTabs({ windowId: 1 });
    await Promise.resolve();
    const reconcileWindow2 = reconcileWindowTabRecords(2, { force: true });
    await Promise.resolve();

    queryCallbacks.get(2)([
      createChromeTabFixture(20, { windowId: 2 }),
      createChromeTabFixture(21, { windowId: 2, index: 1 }),
    ]);
    await reconcileWindow2;
    queryCallbacks.get(1)([
      createChromeTabFixture(10, { windowId: 1 }),
      createChromeTabFixture(11, { windowId: 1, index: 1 }),
    ]);
    const result = await sortWindow1;

    assert.deepEqual(result, {
      ok: false,
      skippedReason: 'superseded',
    });
    assert.deepEqual(movedTabIds, []);
    assert.equal(getTrackedWindowId(), 2);
  },
);

test('organising skips live and pinned reads and bounds the wait for stalled videos', async t => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = [1, 2, 3, 4, 5].map(id => createChromeTabFixture(id, { pinned: id === 1 }));
  replaceAllTabRecords(Object.fromEntries(tabs.map(tab => [tab.id, createTabRecordFixture(tab.id, {
    isLive: tab.id === 2, needsPlaybackRead: true,
  })])));
  const reads = [];
  const moves = [];
  const original = chrome.tabs;
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  t.after(async () => {
    release(null);
    await new Promise(resolve => setImmediate(resolve));
    chrome.tabs = original;
  });
  chrome.tabs = {
    query: async () => tabs,
    get: async id => tabs[id - 1],
    move: async ids => moves.push(ids),
    sendMessage: async id => {
      reads.push(id);
      if (id === 3) return stalled;
      return { url: tabs[id - 1].url, playbackMetricsReady: true,
        mediaDurationSeconds: 100, positionSeconds: id * 10 };
    },
  };
  const start = performance.now();
  const result = await handleOrganiseTabs({ windowId: 1 });
  assert.ok(performance.now() - start < 1000);
  assert.deepEqual(reads.sort(), [3, 4, 5]);
  assert.equal(result.orderChanged, true);
  assert.deepEqual(moves[0].slice(0, 2), [5, 4]);
});

test('organising never moves a previously ready tab using an outstanding reading', async t => {
  resetTrackedWindowStore({ windowId: 1 });
  const tabs = [1, 2, 3].map(id => createChromeTabFixture(id));
  replaceAllTabRecords(Object.fromEntries(tabs.map(tab => [tab.id, createTabRecordFixture(tab.id, {
    remainingSecondsStale: false, videoDetails: { remainingSeconds: 10 - tab.id, durationSeconds: 10 },
  })])));
  const original = chrome.tabs;
  const moves = [];
  const slow = Promise.withResolvers();
  t.after(() => { chrome.tabs = original; });
  chrome.tabs = {
    query: async () => tabs,
    get: async id => tabs[id - 1],
    move: async ids => moves.push(ids),
    sendMessage: async id => {
      if (id === 1) await slow.promise;
      return { url: tabs[id - 1].url, playbackMetricsReady: true,
        mediaDurationSeconds: 10, positionSeconds: id === 1 ? 9 : id };
    },
  };
  const result = await handleOrganiseTabs({ windowId: 1 });
  slow.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(moves, []);
  assert.equal(result.skippedReason, 'playbackPending');
  assert.equal((await handleOrganiseTabs({ windowId: 1 })).orderChanged, true);
  assert.deepEqual(moves, [[1, 3, 2]]);
});

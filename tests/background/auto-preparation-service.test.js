import { hasReadyRemainingTime } from '../../shared/tabs/sort-readiness.js';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { onAutoPreparationTabReplaced, onAutoPreparationWindowRemoved, startAutoPreparation, stopAutoPreparation, stopAndReturnPreparationVideo } from '../../background/auto-preparation/service.js';
import { autoPreparationState, createAutoPreparationState, getAutoPreparation, getPreparationWindowId, setPreparationWindowId } from '../../background/auto-preparation/state.js';
import { getMutableTabRecord, replaceAllTabRecords, resetTrackedWindowStore } from '../../background/windows/tracked-window-store.js';
import { createChromeTabFixture, createTabRecordFixture } from '../helpers/background-test-helpers.js';

import { reconcileWindowTabRecords } from '../../background/tabs/reconcile-window.js';
import { createPreparationServiceFixture, createPreparationStorage } from '../helpers/preparation-service-fixture.js';

beforeEach(() => {
  globalThis.chrome = {};
  createPreparationServiceFixture(0);
  setPreparationWindowId(null);
  for (const key of Object.keys(autoPreparationState)) delete autoPreparationState[key];
  Object.assign(autoPreparationState, createAutoPreparationState());
});

afterEach(async () => {
  await stopAutoPreparation();
});

test('placeholder return selects the replacement video after stopping a pending read', async () => {
  const h = createPreparationServiceFixture(1);
  let enteredRead;
  let releaseRead;
  const entered = new Promise(resolve => { enteredRead = resolve; });
  chrome.tabs.sendMessage = () => new Promise(resolve => {
    releaseRead = resolve;
    enteredRead();
  });
  let focusedWindowId;
  chrome.windows.update = async (id, options) => {
    assert.equal(options.focused, true);
    focusedWindowId = id;
  };
  await startAutoPreparation({ windowId: 1 });
  await entered;
  try {
    const placeholder = [...h.tabs.values()].find(tab => tab.url.includes('/placeholder.html?'));
    h.tabs.set(100, { ...h.tabs.get(1), id: 100 });
    h.tabs.delete(1);
    await onAutoPreparationTabReplaced(100, 1);
    assert.deepEqual(await stopAndReturnPreparationVideo(placeholder), { ok: true });
    assert.equal(getAutoPreparation().status, 'stopped');
    assert.equal(h.tabs.get(100).windowId, 1);
    assert.equal(h.tabs.get(100).active, true);
    assert.equal(focusedWindowId, 1);
    assert.equal(h.tabs.has(placeholder.id), false);
  } finally {
    releaseRead(null);
  }
});

test('placeholder return rejects requests from another page', async () => {
  await assert.rejects(stopAndReturnPreparationVideo({
    id: 2, url: 'https://example.com/?tabId=1&url=https://www.youtube.com/watch?v=test',
  }), /original video URL is unavailable/);
});

test('Stop cancels a start that is waiting for the optional TikTok PiP request', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  chrome.storage = createPreparationStorage();
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const tab = createChromeTabFixture(1, { windowId: 1, active: false });
  chrome.tabs.query = async () => [tab];
  chrome.tabs.get = async () => tab;
  let createWorkspaceCalls = 0;
  chrome.windows = {
    get: async id => ({ id }),
    create: async () => { createWorkspaceCalls += 1; return { id: 99 }; },
  };

  let resolvePipRequest;
  const pipRequestStarted = new Promise(resolve => { resolvePipRequest = resolve; });
  chrome.runtime.sendMessage = async (...args) => {
    if (typeof args[0] !== 'string') return undefined;
    resolvePipRequest();
    return new Promise(resolve => { resolvePipRequest = () => resolve({ ok: true }); });
  };

  const start = startAutoPreparation({ windowId: 1, openTikTokPip: true });
  await pipRequestStarted;
  const stop = await stopAutoPreparation();
  const startResult = await start;
  resolvePipRequest();

  assert.equal(stop.ok, true);
  assert.deepEqual(startResult, { ok: false, error: 'startCancelled' });
  assert.equal(createWorkspaceCalls, 0);
});

test('Stop removes the unstarted preparation progress tab when window creation finishes late', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const saved = {};
  chrome.storage = createPreparationStorage({}, saved);
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const sourceTab = createChromeTabFixture(1, { windowId: 1, active: false });
  const progressTab = createChromeTabFixture(99, {
    windowId: 9,
    url: chrome.runtime.getURL('preparation/progress.html'),
  });
  chrome.tabs.query = async ({ windowId } = {}) => windowId === 9 ? [progressTab] : [sourceTab];
  chrome.tabs.get = async () => sourceTab;
  let removeProgressTabId = null;
  chrome.tabs.remove = async id => { removeProgressTabId = id; };

  let resolveCreatedWindow;
  let signalCreateStarted;
  const createStarted = new Promise(resolve => { signalCreateStarted = resolve; });
  chrome.windows = {
    get: async id => ({ id }),
    create: async () => {
      signalCreateStarted();
      return new Promise(resolve => { resolveCreatedWindow = () => resolve({ id: 9 }); });
    },
  };

  const start = startAutoPreparation({ windowId: 1 });
  await createStarted;
  const stop = await stopAutoPreparation();
  resolveCreatedWindow();

  assert.equal(stop.ok, true);
  assert.deepEqual(await start, { ok: false, error: 'startCancelled' });
  assert.equal(removeProgressTabId, 99);
  assert.equal(getPreparationWindowId(), null);
  assert.equal(saved.autoPreparationWorkspace, undefined);
});

test('does not open TikTok PiP when preparation has no eligible videos', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  chrome.storage = createPreparationStorage();
  chrome.tabs.query = async () => [
    createChromeTabFixture(1, { windowId: 1, url: 'https://example.com', active: true }),
  ];
  let pipRequests = 0;
  chrome.runtime.sendMessage = async (...args) => {
    if (typeof args[0] === 'string') pipRequests += 1;
    return { ok: true };
  };

  const result = await startAutoPreparation({ windowId: 1, openTikTokPip: true });

  assert.deepEqual(result, { ok: false, error: 'noEligibleTabs' });
  assert.equal(pipRequests, 0);
});

test('a selected unready video cannot start a preparation workspace or TikTok request', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  chrome.tabs.query = async () => [createChromeTabFixture(1, { active: true })];
  let pipRequests = 0;
  let workspaceCreates = 0;
  chrome.runtime.sendMessage = async (...args) => {
    if (typeof args[0] === 'string') pipRequests += 1;
  };
  chrome.windows.create = async () => { workspaceCreates += 1; return { id: 9 }; };

  assert.deepEqual(await startAutoPreparation({ windowId: 1, openTikTokPip: true }),
    { ok: false, error: 'noEligibleTabs' });
  assert.equal(pipRequests, 0);
  assert.equal(workspaceCreates, 0);
});

test('completion closes the empty preparation window after preserving source-window candidates', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const saved = {};
  chrome.storage = createPreparationStorage({}, saved);
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const tab = createChromeTabFixture(1, { windowId: 1, active: false });
  const progressTab = createChromeTabFixture(100, {
    windowId: 99,
    url: chrome.runtime.getURL('preparation/progress.html'),
  });
  let queryCount = 0;
  chrome.tabs.query = async ({ windowId } = {}) => {
    if (windowId === 99) return [progressTab];
    if (++queryCount === 2) {
      // A queued candidate selected during setup must still be skipped by the runner.
      tab.active = true;
      resetTrackedWindowStore({ windowId: 2 });
      replaceAllTabRecords({
        20: createTabRecordFixture(20, { windowId: 2 }),
        21: createTabRecordFixture(21, { windowId: 2 }),
      });
    }
    return [tab];
  };
  let removedProgressTabId = null;
  chrome.tabs.remove = async id => {
    removedProgressTabId = id;
    // Chrome closes a window when its last tab is removed. Deliver the
    // lifecycle notification immediately to cover that completion race.
    onAutoPreparationWindowRemoved(99);
  };
  chrome.tabs.get = async () => tab;
  chrome.tabs.move = async () => { assert.fail('active browsing tab must not move'); };
  chrome.windows = {
    get: async id => ({ id }),
    create: async () => ({ id: 99, tabs: [{ id: 100 }] }),
  };
  const result = await startAutoPreparation({ windowId: 1 });
  assert.equal(result.ok, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(getAutoPreparation().status, 'complete');
  assert.equal(getAutoPreparation().total, 1);
  assert.equal(getAutoPreparation().skipped, 1);
  assert.equal(getPreparationWindowId(), null);
  assert.equal(removedProgressTabId, progressTab.id);
  await stopAutoPreparation();
});

test('a sleeping tab retains its preparation record across a setup window switch and Chrome ID replacement', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const saved = {};
  chrome.storage.session = {
    get: async () => structuredClone(saved),
    set: async data => Object.assign(saved, structuredClone(data)),
    remove: async key => { delete saved[key]; },
  };
  const tabs = new Map([
    [1, createChromeTabFixture(1, { windowId: 1, active: true, url: 'https://example.com', index: 0 })],
    [2, createChromeTabFixture(2, { windowId: 1, active: false, discarded: true, index: 1 })],
  ]);
  let nextId = 300;
  chrome.tabs.query = async ({ windowId }) => [...tabs.values()].filter(tab => tab.windowId === windowId);
  chrome.tabs.get = async id => { if (!tabs.has(id)) throw new Error('No tab'); return { ...tabs.get(id) }; };
  chrome.tabs.create = async options => {
    const tab = { id: nextId++, groupId: -1, ...options };
    tabs.set(tab.id, tab);
    return { ...tab };
  };
  chrome.tabs.move = async (id, options) => Object.assign(tabs.get(id), options, { active: false });
  chrome.tabs.update = async (id, options) => Object.assign(tabs.get(id), options, { discarded: false, status: 'complete' });
  chrome.tabs.reload = async id => Object.assign(tabs.get(id), { discarded: false, status: 'loading' });
  chrome.tabs.remove = async id => { tabs.delete(id); };
  chrome.tabs.sendMessage = async id => ({
    url: tabs.get(id).url, metadataDurationSeconds: 60, mediaDurationSeconds: 60,
    positionSeconds: 20, playbackMetricsReady: true,
  });
  chrome.tabs.discard = async id => {
    const replacement = { ...tabs.get(id), id: 222, discarded: true };
    tabs.delete(id);
    tabs.set(replacement.id, replacement);
    return replacement;
  };
  chrome.windows = {
    get: async id => ({ id }),
    create: async () => {
      resetTrackedWindowStore({ windowId: 2 });
      return { id: 199, tabs: [{ id: 200 }] };
    },
  };
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  const deadline = Date.now() + 8000;
  while (getAutoPreparation().status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(getAutoPreparation().status, 'complete');
  assert.equal(getAutoPreparation().ready, 1);
  assert.equal(tabs.has(2), false);
  assert.equal(tabs.get(222).discarded, true);
  assert.equal(tabs.get(222).windowId, 1);
  assert.equal(tabs.get(1).active, true);
  assert.equal(saved['autoPreparedTab:222'].videoDetails.remainingSeconds, 40);
});

test('a failed re-discard does not save a sleeping preparation result', async () => {
  resetTrackedWindowStore({ windowId: 1 });
  const saved = {};
  chrome.storage.session = {
    get: async () => structuredClone(saved),
    set: async data => Object.assign(saved, structuredClone(data)),
    remove: async key => { delete saved[key]; },
  };
  chrome.runtime.getURL = path => `chrome-extension://test/${path}`;
  const tabs = new Map([
    [1, createChromeTabFixture(1, { windowId: 1, active: true, url: 'https://example.com', index: 0 })],
    [2, createChromeTabFixture(2, { windowId: 1, active: false, discarded: true, index: 1 })],
  ]);
  let nextId = 300;
  chrome.tabs.query = async ({ windowId }) => [...tabs.values()].filter(tab => tab.windowId === windowId);
  chrome.tabs.get = async id => { if (!tabs.has(id)) throw new Error('No tab'); return { ...tabs.get(id) }; };
  chrome.tabs.create = async options => {
    const tab = { id: nextId++, groupId: -1, ...options };
    tabs.set(tab.id, tab);
    return { ...tab };
  };
  chrome.tabs.move = async (id, options) => Object.assign(tabs.get(id), options, { active: false });
  chrome.tabs.update = async (id, options) => Object.assign(tabs.get(id), options, { discarded: false, status: 'complete' });
  chrome.tabs.reload = async id => Object.assign(tabs.get(id), { discarded: false, status: 'loading' });
  chrome.tabs.remove = async id => { tabs.delete(id); };
  chrome.tabs.sendMessage = async id => ({
    url: tabs.get(id).url, metadataDurationSeconds: 60, mediaDurationSeconds: 60,
    positionSeconds: 20, playbackMetricsReady: true,
  });
  chrome.tabs.discard = async () => { throw new Error('Cannot discard active tab'); };
  chrome.windows = {
    get: async id => ({ id }),
    create: async () => ({ id: 199, tabs: [{ id: 200 }] }),
  };

  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  const deadline = Date.now() + 8000;
  while (getAutoPreparation().status === 'running' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }

  assert.equal(getAutoPreparation().status, 'complete');
  assert.equal(tabs.get(2).discarded, false);
  assert.equal(saved['autoPreparedTab:2'], undefined);
});

for (const lateResult of ['metrics', 'noReceiver']) {
  test(`Stop returns the tab while a read is stalled and ignores late ${lateResult}`, { timeout: 2000 }, async () => {
    const h = createPreparationServiceFixture(1);
    let releaseRead;
    let enteredRead;
    let injections = 0;
    const entered = new Promise(resolve => { enteredRead = resolve; });
    chrome.tabs.sendMessage = () => new Promise((resolve, reject) => {
      releaseRead = () => lateResult === 'metrics'
        ? resolve({ url: h.tabs.get(1).url, metadataDurationSeconds: 60, mediaDurationSeconds: 60,
          positionSeconds: 20, playbackMetricsReady: true })
        : reject(new Error('Receiving end does not exist'));
      enteredRead();
    });
    await startAutoPreparation({ windowId: 1 });
    await entered;
    try {
      await stopAutoPreparation();
      assert.equal(getAutoPreparation().status, 'stopped');
      assert.equal(h.tabs.get(1).windowId, 1);
      assert.equal(h.tabs.size, 1, 'Placeholder was removed');
      const before = structuredClone(getMutableTabRecord(1));
      releaseRead();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(getMutableTabRecord(1), before);
      assert.equal(injections, 0);
    } finally {
      releaseRead();
      await stopAutoPreparation();
    }
  });
}

for (const failure of ['readError', 'invalidPayload', 'noReceiver']) {
  test(`settling restarts after ${failure} instead of accepting the cached sample`, { timeout: 10000 }, async () => {
    const h = createPreparationServiceFixture(1);
    let reads = 0;
    let failReads = true;
    chrome.tabs.sendMessage = async id => {
      reads++;
      if (reads > 1 && failReads) {
        if (failure === 'invalidPayload') return null;
        throw new Error(failure === 'noReceiver' ? 'Receiving end does not exist' : 'Read failed');
      }
      return { url: h.tabs.get(id).url, metadataDurationSeconds: 60,
        mediaDurationSeconds: 60, positionSeconds: 20, playbackMetricsReady: true };
    };
    await startAutoPreparation({ windowId: 1 });
    try {
      await new Promise(resolve => setTimeout(resolve, 3600));
      assert.ok(reads >= 7);
      assert.equal(getAutoPreparation().status, 'running');
      assert.equal(getAutoPreparation().ready, 0);
      assert.equal(getAutoPreparation().phase, 'reading');
      failReads = false;
      const deadline = Date.now() + 5000;
      while (getAutoPreparation().status === 'running' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(getAutoPreparation().status, 'complete');
      assert.equal(getAutoPreparation().ready, 1);
    } finally {
      await stopAutoPreparation();
    }
  });
}

test('awake preparation results survive completion while a different window is tracked', { timeout: 8000 }, async () => {
  const h = createPreparationServiceFixture(1, () => resetTrackedWindowStore({ windowId: 2 }));
  chrome.tabs.sendMessage = async id => ({ url: h.tabs.get(id).url,
    metadataDurationSeconds: 60, mediaDurationSeconds: 60,
    positionSeconds: 20, playbackMetricsReady: true });
  await startAutoPreparation({ windowId: 1 });
  try {
    const deadline = Date.now() + 5000;
    while (getAutoPreparation().status === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(getAutoPreparation().status, 'complete');
    assert.equal(getAutoPreparation().ready, 1);
    assert.equal(h.saved['autoPreparedTab:1'].discarded, false);
    for (let visit = 0; visit < 2; visit++) {
      await reconcileWindowTabRecords(2, { force: true });
      await reconcileWindowTabRecords(1, { force: true });
      assert.equal(getMutableTabRecord(1).videoDetails.remainingSeconds, 40);
      assert.equal(getMutableTabRecord(1).remainingSecondsStale, false);
    }
  } finally {
    await stopAutoPreparation();
  }
});

test('Stop releases the window for browsing and the next run removes only stale progress', async () => {
  const h = createPreparationServiceFixture(1);
  chrome.tabs.sendMessage = async () => null;
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  const windowId = getPreparationWindowId();
  const progress = await chrome.tabs.create({ windowId, url: chrome.runtime.getURL('preparation/progress.html') });
  const browsing = await chrome.tabs.create({ windowId, url: 'about:blank' });
  await stopAutoPreparation();
  assert.equal(getPreparationWindowId(), null);
  assert.ok(h.tabs.has(progress.id));
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  assert.ok(!h.tabs.has(progress.id));
  assert.ok(h.tabs.has(browsing.id));
});

async function waitForPhase(phase) {
  const deadline = Date.now() + 1000;
  while (getAutoPreparation().phase !== phase && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(getAutoPreparation().phase, phase);
}

test('Stop during settling leaves the initial sample unavailable for sorting', { timeout: 2000 }, async () => {
  const h = createPreparationServiceFixture(1);
  chrome.tabs.sendMessage = async id => ({
    url: h.tabs.get(id).url, mediaDurationSeconds: 60, positionSeconds: 20, playbackMetricsReady: true,
  });
  await startAutoPreparation({ windowId: 1 });
  await waitForPhase('settling');
  await stopAutoPreparation();
  const returned = getMutableTabRecord(1);
  assert.ok(returned);
  assert.equal(hasReadyRemainingTime(returned), false);
  assert.equal(returned.videoDetails.remainingSeconds, null);
  assert.deepEqual(h.saved, {});
});

test('placeholder return selects the replacement created by re-discard during Stop', { timeout: 2000 }, async () => {
  const h = createPreparationServiceFixture(1);
  h.tabs.get(1).discarded = true;
  chrome.tabs.reload = async id => { h.tabs.get(id).discarded = false; };
  chrome.tabs.sendMessage = async () => null;
  chrome.tabs.discard = async id => {
    const replacement = { ...h.tabs.get(id), id: 33, discarded: true };
    h.tabs.delete(id);
    h.tabs.set(33, replacement);
    await onAutoPreparationTabReplaced(33, id);
    return replacement;
  };
  let focused;
  chrome.windows.update = async id => { focused = id; };
  await startAutoPreparation({ windowId: 1 });
  await waitForPhase('reading');
  const placeholder = [...h.tabs.values()].find(tab => tab.url.includes('/placeholder.html?'));
  await stopAndReturnPreparationVideo(placeholder);
  assert.equal(h.tabs.get(33).active, true);
  assert.equal(focused, 1);
  assert.equal(h.tabs.has(placeholder.id), false);
});

test('Stop does not discard a sleeping video navigating elsewhere during return', { timeout: 2000 }, async () => {
  const h = createPreparationServiceFixture(1);
  const video = h.tabs.get(1);
  video.discarded = true;
  chrome.tabs.reload = async () => { video.discarded = false; };
  chrome.tabs.sendMessage = async () => null;
  chrome.tabs.discard = test.mock.fn();
  await startAutoPreparation({ windowId: 1 });
  await waitForPhase('reading');
  video.pendingUrl = 'https://example.org/';
  await stopAutoPreparation();
  assert.equal(chrome.tabs.discard.mock.callCount(), 0);
  assert.equal(video.windowId, 1);
  assert.deepEqual(h.saved, {});
});

test('a recovery link reopens its video instead of selecting an unrelated tab with a reused ID', async () => {
  const h = createPreparationServiceFixture(1);
  const originalUrl = h.tabs.get(1).url;
  h.tabs.get(1).url = 'https://example.org/';
  const placeholder = await chrome.tabs.create({
    windowId: 1, url: chrome.runtime.getURL('preparation/placeholder.html?tabId=1&url=' + encodeURIComponent(originalUrl)),
  });
  chrome.windows.update = async () => {};
  await stopAndReturnPreparationVideo(placeholder);
  assert.equal(h.tabs.get(1).active, false);
  assert.equal(h.tabs.get(placeholder.id).url, originalUrl);
});

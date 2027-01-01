import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutoPreparationRunner } from '../../background/auto-preparation/runner.js';

function harness(overrides = {}) {
  let time = 0;
  const tabs = new Map([1, 2, 3].map(id => [id, { videoId: String(id), active: false, loaded: true, ready: false }]));
  const moved = [];
  const refreshed = [];
  const finishedTabs = [];
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  const runner = createAutoPreparationRunner({
    now: () => time, playbackWaitTimeoutMs: 60, pollMs: 10, settleMs: 10,
    maxAttempts: 1,
    retryTabPreparation: async () => true,
    delay: async ms => { time += ms; },
    inspect: async id => tabs.has(id) ? { ...tabs.get(id) } : null,
    moveTabToPreparationWindow: async id => {
      for (const tab of tabs.values()) tab.active = false;
      tabs.get(id).active = true;
      tabs.get(id).discarded = false;
      moved.push(id);
      return true;
    },
    refresh: async id => { refreshed.push(id); tabs.get(id).ready = true; },
    finishTabPreparation: async (id, _windowId, result) => {
      finishedTabs.push({ id, ...result });
    },
    publish: state => { if (state.status !== 'running') done(state); },
    ...overrides,
  });
  const items = [1, 2, 3].map(id => ({ id, videoId: String(id), title: `Video ${id}` }));
  return { runner, tabs, moved, refreshed, finishedTabs, items, finished,
    now: () => time, advance: ms => { time += ms; } };
}

for (const loaded of [true, false]) {
  test(`read latency counts toward polling and settling begins immediately (loaded=${loaded})`, async () => {
    const reads = [];
    const h = harness({
      playbackWaitTimeoutMs: 15000, pollMs: 500, settleMs: 3000,
      refresh: async id => {
        reads.push(h.now());
        h.advance(200);
        Object.assign(h.tabs.get(id), { ready: true, remainingSeconds: 100 });
      },
    });
    h.tabs.get(1).loaded = loaded;
    h.runner.start(1, h.items.slice(0, 1));
    assert.equal((await h.finished).ready, 1);
    assert.deepEqual(reads, [0, 500, 1000, 1500, 2000, 2500, 3000]);
    assert.equal(h.now(), 3200);
  });
}

test('polling waits only until the deadline and starts no read after it', async () => {
  const reads = [];
  const h = harness({
    playbackWaitTimeoutMs: 25,
    refresh: async () => { reads.push(h.now()); },
  });
  h.runner.start(1, h.items.slice(0, 1));
  assert.equal((await h.finished).skipped, 1);
  assert.deepEqual(reads, [0, 10, 20]);
  assert.equal(h.now(), 25);
});

test('Stop during the polling interval prevents the next read', async () => {
  const h = harness({ delay: async () => { void h.runner.stop(); } });
  h.runner.start(1, h.items);
  assert.equal((await h.finished).status, 'stopped');
  assert.deepEqual(h.refreshed, [1]);
  assert.deepEqual(h.finishedTabs.map(tab => tab.id), [1]);
});

test('auto-preparation moves each tab and waits for playback readiness before advancing', async () => {
  const h = harness();
  h.tabs.get(2).ready = true;
  assert.equal(h.runner.start(1, h.items).ok, true);
  assert.equal(h.runner.start(1, h.items).ok, false);
  const result = await h.finished;
  assert.deepEqual(h.moved, [1, 3]);
  assert.deepEqual([...new Set(h.refreshed)], [1, 3]);
  assert.equal(result.status, 'complete');
  assert.equal(result.ready, 3);
  assert.deepEqual(h.finishedTabs.map(entry => entry.id), [1, 3]);
});

test('stalled tabs time out and do not prevent subsequent tabs from being visited', async () => {
  const h = harness({ refresh: async () => {} });
  h.runner.start(1, h.items);
  const result = await h.finished;
  assert.deepEqual(h.moved, [1, 2, 3]);
  assert.equal(result.skipped, 3);
});

test('production defaults allow a slow tab a minute per attempt and retry twice before skipping', async () => {
  const retries = [];
  const h = harness({
    playbackWaitTimeoutMs: undefined, maxAttempts: undefined,
    refresh: async () => {},
    retryTabPreparation: async id => { retries.push({ id, time: h.now() }); return true; },
  });
  h.runner.start(1, h.items.slice(0, 1));
  const result = await h.finished;
  assert.deepEqual(retries, [{ id: 1, time: 60000 }, { id: 1, time: 120000 }]);
  assert.equal(h.now(), 180000);
  assert.equal(result.skipped, 1);
  assert.equal(result.completed, 1);
  assert.deepEqual(h.moved, [1]);
  assert.equal(h.finishedTabs.length, 1);
});

test('a sleeping tab that succeeds on retry is returned prepared and counted once', async () => {
  let retries = 0;
  const h = harness({
    maxAttempts: 3,
    retryTabPreparation: async () => { retries++; return true; },
    refresh: async id => { if (retries) h.tabs.get(id).ready = true; },
  });
  h.tabs.get(1).discarded = true;
  h.runner.start(1, h.items.slice(0, 1));
  const result = await h.finished;
  assert.equal(retries, 1);
  assert.equal(result.ready, 1);
  assert.equal(result.skipped, 0);
  assert.equal(result.completed, 1);
  assert.deepEqual(h.finishedTabs, [{ id: 1, autoPrepared: true, wasDiscarded: true }]);
});

test('a slow initial load can succeed after the former fifteen-second limit', async () => {
  const h = harness({
    playbackWaitTimeoutMs: undefined,
    inspect: async id => {
      const tab = h.tabs.get(id);
      tab.loaded = h.now() >= 20000;
      return { ...tab };
    },
    refresh: async id => { h.tabs.get(id).ready = h.now() >= 20000; },
  });
  h.runner.start(1, h.items.slice(0, 1));
  assert.equal((await h.finished).ready, 1);
  assert.ok(h.now() >= 20000);
});

test('Stop during retry prevents another read and returns the tab', async () => {
  const h = harness({
    maxAttempts: 3, refresh: async () => {},
    retryTabPreparation: async () => { void h.runner.stop(); return true; },
  });
  h.runner.start(1, h.items);
  assert.equal((await h.finished).status, 'stopped');
  assert.deepEqual(h.moved, [1]);
  assert.equal(h.finishedTabs.length, 1);
});

test('navigation while waiting and a failed retry guard prevent further retries', async () => {
  for (const navigated of [true, false]) {
    let retries = 0;
    const h = harness({
      maxAttempts: 3,
      refresh: async id => { if (navigated) h.tabs.get(id).videoId = 'another-video'; },
      retryTabPreparation: async () => { retries++; return false; },
    });
    h.runner.start(1, h.items.slice(0, 1));
    assert.equal((await h.finished).skipped, 1);
    assert.equal(retries, navigated ? 0 : 1);
  }
});

test('Stop prevents further moves even while a read is in flight', async () => {
  let releaseRead;
  let enteredRead;
  const entered = new Promise(resolve => { enteredRead = resolve; });
  const h = harness({ refresh: () => new Promise(resolve => { releaseRead = resolve; enteredRead(); }) });
  h.runner.start(1, h.items);
  await entered;
  h.runner.stop();
  releaseRead();
  await h.finished;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.moved, [1]);
  assert.equal(h.runner.snapshot().status, 'stopped');
});

test('manual tab switching stops auto-preparation instead of taking focus back', async () => {
  const h = harness({ refresh: async id => { h.tabs.get(id).active = false; } });
  h.runner.start(1, h.items);
  assert.equal((await h.finished).status, 'stopped');
  assert.deepEqual(h.moved, [1]);
});

test('removed, navigated and excluded tabs are skipped before moving', async () => {
  const h = harness();
  h.tabs.delete(1);
  h.tabs.get(2).videoId = 'different-video';
  h.tabs.get(3).excluded = true;
  h.runner.start(1, h.items);
  assert.equal((await h.finished).skipped, 3);
  assert.deepEqual(h.moved, []);
});

test('a sleeping tab is woken before collecting playback data', async () => {
  let inspections = 0;
  const h = harness({
    playbackWaitTimeoutMs: 100,
    inspect: async id => {
      const tab = h.tabs.get(id);
      if (tab.active && ++inspections >= 3) tab.loaded = true;
      return { ...tab };
    },
    refresh: async id => {
      assert.equal(h.tabs.get(id).discarded, false);
      h.refreshed.push(id);
      h.tabs.get(id).ready = true;
    },
  });
  h.tabs.get(1).loaded = false;
  h.tabs.get(1).discarded = true;
  h.runner.start(1, h.items.slice(0, 1));
  const result = await h.finished;
  assert.deepEqual(h.moved, [1]);
  assert.deepEqual([...new Set(h.refreshed)], [1]);
  assert.equal(result.ready, 1);
  assert.deepEqual(h.finishedTabs, [{
    id: 1, autoPrepared: true, wasDiscarded: true,
  }]);
});

test('preparation reads valid playback while the full page remains loading', async () => {
  const h = harness();
  h.tabs.get(1).loaded = false;
  h.runner.start(1, h.items.slice(0, 1));
  const result = await h.finished;
  assert.equal(result.ready, 1);
  assert.equal(result.skipped, 0);
  assert.equal(h.tabs.get(1).loaded, false);
  assert.ok(h.refreshed.length > 0);
});

test('auto-preparation waits again when YouTube restores a saved playback position', async () => {
  let refreshCount = 0;
  const h = harness({
    playbackWaitTimeoutMs: 120,
    settleMs: 20,
    refresh: async id => {
      refreshCount += 1;
      const tab = h.tabs.get(id);
      tab.ready = true;
      tab.remainingSeconds = refreshCount < 3 ? 100 : 40;
    },
  });

  h.runner.start(1, h.items.slice(0, 1));
  const result = await h.finished;

  assert.equal(result.ready, 1);
  assert.ok(refreshCount >= 4);
  assert.equal(h.finishedTabs[0].autoPrepared, true);
});

test('Stop waits for a pending move and returns the tab before allowing a new run', async () => {
  let release;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const h = harness({ moveTabToPreparationWindow: () => new Promise(resolve => { release = resolve; entered(); }) });
  h.runner.start(1, h.items);
  await waiting;
  const stopped = h.runner.stop();
  assert.equal(h.runner.start(1, h.items).ok, false);
  assert.equal(h.runner.snapshot().status, 'running');
  release(true);
  await stopped;
  assert.deepEqual(h.finishedTabs.map(tab => tab.id), [1]);
  assert.equal(h.runner.snapshot().status, 'stopped');
});

test('a failed move still runs restoration and workspace cleanup', async () => {
  let cleaned = false;
  const h = harness({ moveTabToPreparationWindow: async () => { throw new Error('move failed'); }, cleanup: async () => { cleaned = true; } });
  h.runner.start(1, h.items);
  const result = await h.finished;
  assert.equal(result.reason, 'move failed');
  assert.equal(h.finishedTabs.length, 1);
  assert.equal(cleaned, true);
});

test('a tab selected by the user before moving is skipped and counted', async () => {
  const h = harness({ moveTabToPreparationWindow: async () => false });
  h.runner.start(1, h.items);
  const result = await h.finished;
  assert.equal(result.completed, 3);
  assert.equal(result.skipped, 3);
});

test('a pending return is visible in status and Stop reports that it is waiting', async () => {
  let releaseReturn;
  let enteredReturn;
  const returning = new Promise(resolve => { enteredReturn = resolve; });
  const h = harness({ finishTabPreparation: () => new Promise(resolve => { releaseReturn = resolve; enteredReturn(); }) });
  h.runner.start(1, h.items);
  await returning;
  assert.equal(h.runner.snapshot().phase, 'returning');
  const stopped = h.runner.stop();
  assert.equal(h.runner.snapshot().phase, 'stopping');
  releaseReturn();
  await stopped;
  assert.equal(h.runner.snapshot().status, 'stopped');
  assert.equal(h.runner.snapshot().phase, null);
});

test('a tab becoming ineligible while waiting is returned without retrying', async () => {
  let retries = 0;
  const h = harness({
    maxAttempts: 3,
    refresh: async id => { h.tabs.get(id).excluded = true; },
    retryTabPreparation: async () => { retries++; return true; },
  });
  h.runner.start(1, h.items.slice(0, 1));
  assert.equal((await h.finished).skipped, 1);
  assert.equal(retries, 0);
  assert.deepEqual(h.finishedTabs, [{ id: 1, autoPrepared: false, wasDiscarded: undefined }]);
});

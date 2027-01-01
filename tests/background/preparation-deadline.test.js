import assert from 'node:assert/strict';
import test, { after, before, mock } from 'node:test';
import { createPreparationServiceFixture } from '../helpers/preparation-service-fixture.js';
import { getAutoPreparation } from '../../background/auto-preparation/state.js';
import { getMutableTabRecord } from '../../background/windows/tracked-window-store.js';

// Install one clock before importing the runner, which captures Date.now.
before(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }));
after(() => mock.timers.reset());

test('the attempt deadline cancels a stalled playback sample and rejects late data', { timeout: 2000 }, async () => {
  const { startAutoPreparation, stopAutoPreparation } = await import(
    '../../background/auto-preparation/service.js'
  );
  const h = createPreparationServiceFixture(1);
  let enteredOperation;
  const entered = new Promise(resolve => { enteredOperation = resolve; });
  let releaseOperation;
  const operations = [];
  let reloads = 0;
  chrome.tabs.reload = async id => {
    reloads++;
    // Navigation during retry ends the run without another preparation attempt.
    h.tabs.get(id).url = 'https://example.com';
  };
  chrome.scripting.executeScript = async ({ args }) => {
    const operation = args[2];
    operations.push(operation);
    if (operation === 'sample') {
      mock.timers.tick(59900);
      enteredOperation();
      return new Promise(resolve => { releaseOperation = resolve; });
    }
    return [{ result: true }];
  };
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  await entered;
  try {
    mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reloads, 1, 'Retry starts when the remaining 100 ms expires');
    assert.equal(getAutoPreparation().status, 'complete');
    assert.equal(getAutoPreparation().skipped, 1);
    assert.equal(operations.filter(operation => operation === 'sample').length, 1);
    const before = structuredClone(getMutableTabRecord(1));
    releaseOperation([{ result: {
      url: 'https://www.youtube.com/watch?v=1', playbackMetricsReady: true,
      metadataDurationSeconds: 60, mediaDurationSeconds: 60, positionSeconds: 20,
    } }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(getMutableTabRecord(1), before);
    assert.equal(getAutoPreparation().ready, 0);
  } finally {
    await stopAutoPreparation();
    releaseOperation([{ result: null }]);
  }
});

test('a navigation starting during retry cleanup prevents the reload', { timeout: 2000 }, async () => {
  const { startAutoPreparation, stopAutoPreparation } = await import('../../background/auto-preparation/service.js');
  const h = createPreparationServiceFixture(1);
  chrome.tabs.reload = mock.fn();
  chrome.scripting.executeScript = async ({ args }) => {
    if (args[2] === 'sample') mock.timers.tick(59999);
    if (args[2] === 'stop') h.tabs.get(1).pendingUrl = 'https://example.org/';
    return [{ result: null }];
  };
  try {
    assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getAutoPreparation().status, 'complete');
    assert.equal(getAutoPreparation().skipped, 1);
    assert.equal(h.tabs.get(1).pendingUrl, 'https://example.org/');
    assert.equal(chrome.tabs.reload.mock.callCount(), 0);
  } finally {
    await stopAutoPreparation();
  }
});

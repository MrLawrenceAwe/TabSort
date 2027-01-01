import assert from 'node:assert/strict';
import test from 'node:test';
import { getSortState } from '../../background/windows/tracked-window-store.js';
import { getAutoPreparation } from '../../background/auto-preparation/state.js';
import { RUNTIME_MESSAGE_TYPES } from '../../shared/messages.js';
import { createPreparationServiceFixture } from '../helpers/preparation-service-fixture.js';

test('100 moved tabs use one injection per poll and batch snapshots while the popup is closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { startAutoPreparation, stopAutoPreparation } = await import('../../background/auto-preparation/service.js');
  const h = createPreparationServiceFixture(100);
  for (const tab of h.tabs.values()) tab.status = 'loading';
  const operations = [];
  chrome.scripting.executeScript = async ({ args }) => {
    operations.push(args[2]);
    return [{ result: args[2] === 'sample' ? {
      playbackMetricsReady: true, mediaDurationSeconds: 60, positionSeconds: 20, isLive: false,
    } : null }];
  };
  const snapshots = () => h.messages.filter(m => m.type === RUNTIME_MESSAGE_TYPES.TAB_SNAPSHOT_UPDATED);
  async function advance(ms) {
    await new Promise(resolve => setImmediate(resolve));
    for (let elapsed = 0; elapsed < ms; elapsed += 500) {
      t.mock.timers.tick(500);
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  await advance(150000);
  assert.equal(snapshots().length, 1);
  assert.equal(getSortState().sortSummary.readyCount, 50);
  await advance(150000);
  assert.equal(getAutoPreparation().status, 'complete');
  assert.equal(getAutoPreparation().ready, 100);
  assert.equal(operations.length, 800);
  assert.equal(operations.filter(op => op === 'stop').length, 100);
  assert.equal(snapshots().length, 2);
  const final = snapshots().at(-1).payload;
  assert.equal(final.autoPreparation.status, 'complete');
  assert.equal(Object.keys(final.tabRecordsById).length, 100);
  assert.ok(Object.values(final.tabRecordsById).every(r => r.videoDetails.remainingSeconds === 40));
  const progress = h.messages.filter(m => m.type === RUNTIME_MESSAGE_TYPES.AUTO_PREPARATION_UPDATED);
  assert.ok(progress.some(m => m.autoPreparation.completed === 50));
  assert.ok(progress.every(m => !m.payload && !m.tabRecordsById));

  // A visible popup still gets intermediate results, even when it closes mid-run.
  let popupOpen = true;
  const next = createPreparationServiceFixture(3);
  chrome.runtime.getContexts = async ({ documentUrls }) =>
    popupOpen && documentUrls?.includes(chrome.runtime.getURL('popup/popup.html')) ? [{}] : [];
  chrome.tabs.sendMessage = async () => ({
    playbackMetricsReady: true, mediaDurationSeconds: 60, positionSeconds: 20, isLive: false,
  });
  assert.equal((await startAutoPreparation({ windowId: 1 })).ok, true);
  await advance(3000);
  assert.ok(next.messages.some(m => m.payload?.autoPreparation.status === 'running' &&
    m.payload.tabRecordsById[1].videoDetails?.remainingSeconds === 40));
  popupOpen = false;
  await advance(3000);
  assert.equal(getAutoPreparation().ready, 2);
  assert.equal(next.messages.filter(m => m.payload).length, 2);
  const stopped = stopAutoPreparation();
  await advance(500);
  await stopped;
  const last = next.messages.filter(m => m.payload).at(-1).payload;
  assert.equal(last.autoPreparation.status, 'stopped');
  assert.equal(last.sortSummary.readyCount, 2);
});

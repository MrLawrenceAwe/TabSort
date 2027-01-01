import assert from 'node:assert/strict';
import test from 'node:test';
import { autoPreparationState } from '../../background/auto-preparation/state.js';
import { broadcastSnapshotUpdate } from '../../background/tab-snapshot.js';

test('a popup opened during a pending visibility check receives the latest preparation update', async () => {
  const firstCheck = Promise.withResolvers();
  const messages = [];
  let checks = 0;
  globalThis.chrome = { runtime: {
    getURL: path => path,
    getContexts: async () => ++checks === 1 ? firstCheck.promise : [{}],
    sendMessage: async message => { messages.push(message); },
  } };
  autoPreparationState.status = 'running';
  broadcastSnapshotUpdate();

  // Chrome captured an empty result before the popup opened.
  for (const completed of [1, 2]) {
    autoPreparationState.completed = completed;
    broadcastSnapshotUpdate();
  }
  assert.equal(checks, 1);
  firstCheck.resolve([]);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(checks, 2);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.autoPreparation.completed, 2);
});

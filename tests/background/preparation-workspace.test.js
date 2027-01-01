import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreparationWorkspace } from '../../background/auto-preparation/workspace.js';

function harness() {
  const saved = {};
  let nextId = 10;
  const tabs = new Map([
    [1, { id: 1, windowId: 1, index: 0, active: true, url: 'https://example.com', groupId: -1 }],
    [2, { id: 2, windowId: 1, index: 1, active: false, url: 'https://www.youtube.com/watch?v=test', groupId: 7 }],
  ]);
  const calls = [];
  globalThis.chrome = {
    runtime: { id: 'test', getURL: path => `chrome-extension://test/${path}` },
    storage: { local: {
      get: async key => ({ [key]: structuredClone(saved[key]) }),
      set: async values => Object.assign(saved, structuredClone(values)),
      remove: async key => { delete saved[key]; },
    } },
    windows: {
      get: async id => ({ id }),
      create: async options => {
        calls.push(['window', options]);
        tabs.set(9, { id: 9, windowId: 3, index: 0, url: options.url, active: true });
        return { id: 3, tabs: [tabs.get(9)] };
      },
    },
    tabGroups: {
      get: async id => ({ id, windowId: 1, title: 'Videos', color: 'grey', collapsed: false }),
    },
    tabs: {
      get: async id => { if (!tabs.has(id)) throw new Error('No tab'); return { ...tabs.get(id) }; },
      create: async options => {
        const tab = { id: nextId++, groupId: -1, index: tabs.size, ...options };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      move: async (id, options) => {
        calls.push(['move', id, options]);
        assert.ok(saved.autoPreparationWorkspace.transfer, 'journal exists before moving');
        const tab = tabs.get(id);
        const crossingWindows = options.windowId != null && options.windowId !== tab.windowId;
        Object.assign(tab, options, crossingWindows ? { active: false, groupId: -1 } : {});
        if (tab.index === -1) tab.index = Math.max(...[...tabs.values()].map(item => item.index)) + 1;
      },
      ungroup: async id => { calls.push(['ungroup', id]); tabs.get(id).groupId = -1; },
      update: async (id, options) => {
        calls.push(['update', id, options]);
        const tab = tabs.get(id);
        if ('muted' in options) tab.mutedInfo = { muted: options.muted, reason: 'extension', extensionId: 'test' };
        if ('active' in options) tab.active = options.active;
        if ('pinned' in options) tab.pinned = options.pinned;
        return { ...tab };
      },
      reload: async id => { calls.push(['reload', id]); Object.assign(tabs.get(id), { discarded: false, status: 'loading' }); },
      group: async ({ tabIds, groupId }) => { tabs.get(tabIds).groupId = groupId; },
      remove: async id => { tabs.delete(id); },
      query: async ({ windowId }) => [...tabs.values()]
        .filter(tab => windowId == null || tab.windowId === windowId)
        .map(tab => ({ ...tab })),
    },
  };
  return { workspace: createPreparationWorkspace(), tabs, saved, calls };
}

test('moves only the video and restores its placeholder position/group without activating it', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  assert.equal(h.tabs.get(2).windowId, 3);
  assert.equal(h.tabs.get(1).active, true);
  const placeholder = h.tabs.get(h.workspace.transfer.placeholderId);
  assert.equal(placeholder.groupId, 7);
  placeholder.index = 4; // User rearranges tabs while preparation is running.
  await h.workspace.returnTab();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.get(2).index, 4);
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.tabs.get(2).active, false);
  assert.equal(h.tabs.has(placeholder.id), false);
  assert.equal(h.calls[0][1].focused, false);
});

test('never moves the current browsing tab', async () => {
  const h = harness();
  await h.workspace.create(1);
  assert.equal(await h.workspace.moveTabToPreparationWindow(1, 1, h.tabs.get(1).url), false);
  assert.equal(h.workspace.transfer, null);
});

for (const pinDuringReturn of [false, true]) {
  test(`preserves a video pinned ${pinDuringReturn ? 'while returning' : 'in the preparation window'} instead of regrouping it`, async () => {
    const h = harness();
    await h.workspace.create(1);
    await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
    const placeholderId = h.workspace.transfer.placeholderId;
    const move = chrome.tabs.move;
    chrome.tabs.move = async (id, options) => {
      await move(id, options);
      if (id === 2 && options.windowId === 1) {
        Object.assign(h.tabs.get(2), { pinned: pinDuringReturn, index: pinDuringReturn ? 0 : 4 });
      }
    };
    const update = chrome.tabs.update;
    chrome.tabs.update = async (id, options) => {
      await update(id, options);
      if (options.pinned) Object.assign(h.tabs.get(id), { index: 0, groupId: -1 });
    };
    // Chrome silently unpins a tab when adding it to a group.
    chrome.tabs.group = async ({ tabIds, groupId }) => {
      Object.assign(h.tabs.get(tabIds), { pinned: false, groupId });
    };
    if (!pinDuringReturn) h.tabs.get(2).pinned = true;
    await h.workspace.finishSession();
    assert.equal(h.tabs.get(2).windowId, 1);
    assert.equal(h.tabs.get(2).pinned, true);
    assert.equal(h.tabs.get(2).groupId, -1);
    assert.equal(h.tabs.get(2).index, 0);
    assert.equal(h.tabs.get(1).active, true);
    assert.equal(h.tabs.has(placeholderId), false);
    assert.equal(h.saved.autoPreparationWorkspace, undefined);
  });
}

test('a worker restart returns a journaled tab and removes its stale progress page and placeholder', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  const placeholderId = h.workspace.transfer.placeholderId;
  h.tabs.set(30, { id: 30, windowId: 3, index: 1, url: 'https://example.com', active: false });
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.has(placeholderId), false);
  assert.equal(h.tabs.has(9), false);
  assert.equal(h.tabs.has(30), true);
  assert.equal(h.saved.autoPreparationWorkspace, undefined);
});

test('extension reload clears session storage without losing the return journal or group', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  h.tabs.delete(h.workspace.transfer.placeholderId);
  // Chrome clears the entire session area on extension reload, not local.
  chrome.storage.session = { get: async () => ({}) };
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.get(2).index, 1);
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.saved.autoPreparationWorkspace, undefined);
});

test('recovery recreates the original group when a reload removes its sole placeholder', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  h.tabs.delete(h.workspace.transfer.placeholderId);
  chrome.tabGroups.get = async () => { throw new Error('Group removed'); };
  let restoredGroup;
  chrome.tabs.group = async ({ tabIds }) => { h.tabs.get(tabIds).groupId = 8; return 8; };
  chrome.tabGroups.update = async (id, details) => { restoredGroup = { id, ...details }; };
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.get(2).groupId, 8);
  assert.deepEqual(restoredGroup, { id: 8, title: 'Videos', color: 'grey', collapsed: false });
});

test('closing the original window leaves the real video in preparation and clears the journal', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  h.tabs.delete(h.workspace.transfer.placeholderId);
  chrome.windows.get = async () => { throw new Error('No window'); };
  await h.workspace.finishSession();
  assert.equal(h.tabs.get(2).windowId, 3);
  assert.equal(h.saved.autoPreparationWorkspace, undefined);
  assert.equal(h.workspace.transfer, null);
});

test('closing the preparation video preserves a placeholder with the original URL', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  const placeholderId = h.workspace.transfer.placeholderId;
  h.tabs.delete(2);
  await h.workspace.finishSession();
  assert.equal(new URL(h.tabs.get(placeholderId).url).searchParams.get('url'), 'https://www.youtube.com/watch?v=test');
});

test('a tab moved elsewhere by the user is left there', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  h.tabs.get(2).windowId = 5;
  await h.workspace.finishSession();
  assert.equal(h.tabs.get(2).windowId, 5);
});


test('Chrome tab replacement updates the recovery journal and returns the replacement', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  h.tabs.set(22, { ...h.tabs.get(2), id: 22 });
  h.tabs.delete(2);
  await h.workspace.replaceTabId(22, 2);
  assert.equal(h.saved.autoPreparationWorkspace.transfer.tabId, 22);
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(22).windowId, 1);
  assert.equal(h.tabs.get(22).groupId, 7);
});

test('sleeping grouped tabs are explicitly ungrouped before crossing windows', async () => {
  const h = harness();
  h.tabs.get(2).discarded = true;
  const move = chrome.tabs.move;
  chrome.tabs.move = async (id, options) => {
    if (options.windowId != null && options.windowId !== h.tabs.get(id).windowId) {
      assert.equal(h.tabs.get(id).groupId, -1, 'cross-window moves must start ungrouped');
    }
    return move(id, options);
  };
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  assert.ok(h.calls.some(call => call[0] === 'ungroup' && call[1] === 2));
  assert.equal(h.tabs.get(2).discarded, false);
  const wakeIndex = h.calls.findIndex(call => call[0] === 'reload' && call[1] === 2);
  const activateIndex = h.calls.findIndex(call => call[0] === 'update' && call[1] === 2 && call[2].active);
  assert.ok(wakeIndex >= 0 && wakeIndex < activateIndex);
  await h.workspace.returnTab();
  assert.equal(h.tabs.get(2).groupId, 7);
});

test('loaded videos are never reloaded during preparation', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  assert.equal(h.calls.some(call => call[0] === 'reload'), false);
});

test('failed wake still allows restoration of the sleeping video', async () => {
  const h = harness();
  h.tabs.get(2).discarded = true;
  chrome.tabs.reload = async () => { throw new Error('reload failed'); };
  await h.workspace.create(1);
  await assert.rejects(h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url), /Waking sleeping video: reload failed/);
  await h.workspace.finishSession();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.tabs.get(2).discarded, true);
});

test('failed outward moves restore the video to the source group', async () => {
  const h = harness();
  const move = chrome.tabs.move;
  chrome.tabs.move = async (id, options) => {
    if (id === 2 && options.windowId === 3) throw new Error('group continuity');
    return move(id, options);
  };
  await h.workspace.create(1);
  await assert.rejects(h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url), /Moving video to preparation window: group continuity/);
  assert.equal(h.tabs.get(2).groupId, -1);
  await h.workspace.finishSession();
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.saved.autoPreparationWorkspace, undefined);
});

test('a failed group restoration can be retried after the video has already returned', async () => {
  const h = harness();
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  const group = chrome.tabs.group;
  chrome.tabs.group = async () => { throw new Error('temporary group failure'); };
  await assert.rejects(h.workspace.returnTab(), /Restoring video group: temporary group failure/);
  assert.equal(h.tabs.get(2).windowId, 1);
  assert.ok(h.workspace.transfer);
  chrome.tabs.group = group;
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.saved.autoPreparationWorkspace, undefined);
});

test('mute precedes movement, wake and activation and is restored during recovery', async () => {
  const h = harness();
  h.tabs.get(2).discarded = true;
  await h.workspace.create(1);
  await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
  const actions = h.calls.filter(call => call[1] === 2);
  const mute = actions.findIndex(call => call[2]?.muted === true);
  assert.ok(mute >= 0 && mute < actions.findIndex(call => call[0] === 'move'));
  assert.equal(h.tabs.get(2).mutedInfo.muted, true);
  await createPreparationWorkspace().recover();
  assert.equal(h.tabs.get(2).mutedInfo.muted, false);
});

test('preparation preserves existing mutes and subsequent user changes', async () => {
  for (const initiallyMuted of [true, false]) {
    const h = harness();
    const tab = h.tabs.get(2);
    tab.mutedInfo = { muted: initiallyMuted, reason: 'user' };
    await h.workspace.create(1);
    await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
    if (initiallyMuted) assert.equal(tab.mutedInfo.reason, 'user');
    tab.mutedInfo = { muted: true, reason: 'user' };
    await h.workspace.finishSession();
    assert.deepEqual(tab.mutedInfo, { muted: true, reason: 'user' });
  }
});

for (const change of [{ active: true }, { pinned: true }, { url: 'https://www.youtube.com/watch?v=other' }]) {
  test(`skips a tab whose ${Object.keys(change)[0]} changes during mute`, async () => {
    const h = harness();
    const update = chrome.tabs.update;
    chrome.tabs.update = async (id, options) => {
      const result = await update(id, options);
      if (options.muted) Object.assign(h.tabs.get(id), change);
      return result;
    };
    await h.workspace.create(1);
    assert.equal(await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url), false);
    await h.workspace.returnTab();
    assert.equal(h.tabs.get(2).windowId, 1);
    assert.equal(h.tabs.get(2).mutedInfo.muted, false);
    assert.equal(h.calls.some(([action]) => action === 'ungroup'), false);
    assert.equal(h.calls.some(([action, id]) => action === 'move' && id === 2), false);
    assert.equal(h.tabs.has(10), false);
  });
}

test('rechecks selection after ungrouping and restores the group in place', async () => {
  const h = harness();
  const ungroup = chrome.tabs.ungroup;
  chrome.tabs.ungroup = async id => {
    await ungroup(id);
    h.tabs.get(id).active = true;
  };
  await h.workspace.create(1);
  assert.equal(await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url), false);
  await h.workspace.returnTab();
  assert.equal(h.tabs.get(2).active, true);
  assert.equal(h.tabs.get(2).groupId, 7);
  assert.equal(h.calls.some(([action, id, options]) => action === 'move' && id === 2 && options.windowId), false);
});

for (const field of ['url', 'pendingUrl']) {
  test(`preserves a placeholder whose ${field} changes while the video returns`, async () => {
    const h = harness();
    await h.workspace.create(1);
    await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
    const { placeholderId } = h.workspace.transfer;
    const move = chrome.tabs.move;
    chrome.tabs.move = async (id, options) => {
      await move(id, options);
      if (options.windowId === 1) h.tabs.get(placeholderId)[field] = 'https://example.org/';
    };
    await h.workspace.finishSession();
    assert.equal(h.tabs.get(placeholderId)?.[field], 'https://example.org/');
    assert.equal(h.tabs.get(2).windowId, 1);
    assert.equal(h.saved.autoPreparationWorkspace, undefined);
  });
}

for (const scenario of ['different video', 'unrelated page', 'pending navigation', 'missing video ID']) {
  test(`recovery leaves an unverifiable tab and its recovery link in place: ${scenario}`, async () => {
    const h = harness();
    await h.workspace.create(1);
    await h.workspace.moveTabToPreparationWindow(2, 1, h.tabs.get(2).url);
    const transfer = h.saved.autoPreparationWorkspace.transfer;
    assert.equal(transfer.videoId, 'test');
    const tab = h.tabs.get(2);
    if (scenario === 'different video') tab.url = 'https://www.youtube.com/watch?v=other';
    if (scenario === 'unrelated page') tab.url = 'https://example.org/';
    if (scenario === 'pending navigation') tab.pendingUrl = 'https://example.org/';
    if (scenario === 'missing video ID') delete transfer.videoId;
    h.calls.length = 0;
    await createPreparationWorkspace().recover();
    assert.equal(h.calls.some(([action]) => action === 'move'), false);
    assert.equal(tab.windowId, 3);
    assert.equal(tab.mutedInfo.muted, false);
    assert.ok(h.tabs.has(transfer.placeholderId));
    assert.equal(h.saved.autoPreparationWorkspace, undefined);
  });
}

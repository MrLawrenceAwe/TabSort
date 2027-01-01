import { getYouTubeVideoId } from '../../shared/youtube/urls.js';
import { getTab } from '../tabs/chrome-tabs.js';

export function matchesPreparationVideo(tab, videoId) {
  return Boolean(videoId) && getYouTubeVideoId(tab?.url) === videoId &&
    (!tab.pendingUrl || tab.pendingUrl === tab.url);
}

const JOURNAL_KEY = 'autoPreparationWorkspace';

// A placeholder keeps both the position and even a one-tab group alive. The
// journal is written before moving a real tab so a worker restart can return it.
export function createPreparationWorkspace() {
  let workspace = null;
  // Extension reloads clear storage.session. The return journal must survive
  // reload/update as well as service-worker suspension.
  const persist = () => chrome.storage.local.set({ [JOURNAL_KEY]: workspace });
  async function step(label, action) {
    try { return await action(); } catch (error) {
      throw new Error(`${label}: ${error?.message || error}`, { cause: error });
    }
  }
  const readTab = async id => { try { return await getTab(id); } catch { return null; } };
  function isPlaceholder(tab) {
    if (!tab?.url || (tab.pendingUrl && tab.pendingUrl !== tab.url)) return false;
    const url = new URL(tab.url);
    const videoId = getYouTubeVideoId(url.searchParams.get('url'));
    url.search = '';
    url.hash = '';
    return url.href === chrome.runtime.getURL('preparation/placeholder.html') &&
      videoId === workspace.transfer.videoId;
  }

  async function removeProgressTabs(windowId, { signal } = {}) {
    if (signal?.aborted) return false;
    let tabs;
    try {
      tabs = await chrome.tabs.query({ windowId });
    } catch {
      return true;
    }
    if (signal?.aborted) return false;
    const progressUrl = chrome.runtime.getURL('preparation/progress.html');
    for (const tab of tabs.filter(tab => tab?.url === progressUrl)) {
      if (signal?.aborted) return false;
      await chrome.tabs.remove(tab.id).catch(() => {});
    }
    return true;
  }

  async function restoreTabSound(transfer) {
    if (!transfer.mutedForPreparation) return;
    const tab = await readTab(transfer.tabId);
    const mute = tab?.mutedInfo;
    // Leave any later user or other extension mute untouched.
    if (mute?.muted && mute.reason === 'extension' && mute.extensionId === chrome.runtime.id) {
      await step('Restoring tab sound', () => chrome.tabs.update(tab.id, { muted: false }));
    }
  }

  async function returnTab({ recovering = false } = {}) {
    const transfer = workspace?.transfer;
    if (!transfer) return null;
    const tab = await readTab(transfer.tabId);
    const placeholder = await readTab(transfer.placeholderId);
    if (!tab) {
      // The user closed the preparation tab/window. Keep its recovery link.
      workspace.transfer = null;
      await persist();
      return null;
    }
    // Local journals outlive browser sessions, but numeric tab IDs do not.
    // Keep the recovery link when the saved video cannot be verified.
    if (recovering && !matchesPreparationVideo(tab, transfer.videoId)) {
      await restoreTabSound(transfer);
      workspace.transfer = null;
      await persist();
      return null;
    }
    if (tab.windowId === workspace.windowId || tab.windowId === transfer.returnWindowId) {
      const destination = isPlaceholder(placeholder) ? placeholder.windowId : transfer.sourceWindowId;
      try { await chrome.windows.get(destination); } catch {
        // There is nowhere to return the tab. It is already safe in the
        // preparation window, so do not leave a journal that would prevent
        // every later preparation run from starting.
        await restoreTabSound(transfer);
        workspace.transfer = null;
        await persist();
        return tab;
      }
      const index = isPlaceholder(placeholder) ? placeholder.index : transfer.index;
      // Enter at the end: an ungrouped tab cannot be inserted inside a group.
      transfer.returnWindowId = destination;
      await persist();
      if (tab.windowId !== destination) {
        if (tab.groupId >= 0) await step('Ungrouping video before returning', () => chrome.tabs.ungroup(tab.id));
        await step('Returning video to its window', () => chrome.tabs.move(tab.id, { windowId: destination, index: -1 }));
      }
      let returned = await getTab(tab.id);
      // Chrome can also clear a pin when moving between windows.
      if (tab.pinned && !returned.pinned) {
        await step('Restoring video pin', () => chrome.tabs.update(tab.id, { pinned: true }));
        returned = await getTab(tab.id);
      }
      // Grouping a pinned tab silently unpins it. A user's new pin takes
      // precedence over the original group and position in the unpinned strip.
      if (!returned.pinned) {
        if (isPlaceholder(placeholder) && placeholder.groupId >= 0) {
          await step('Restoring video group', () => chrome.tabs.group({ tabIds: tab.id, groupId: placeholder.groupId }));
        } else if (!isPlaceholder(placeholder) && transfer.group) {
          const group = await chrome.tabGroups.get(transfer.group.id).catch(() => null);
          if (group?.windowId === destination) {
            await step('Restoring saved video group', () => chrome.tabs.group({ tabIds: tab.id, groupId: group.id }));
          } else if (!group) {
            const groupId = await step('Recreating video group', () => chrome.tabs.group({ tabIds: tab.id }));
            await chrome.tabGroups.update(groupId, {
              title: transfer.group.title, color: transfer.group.color, collapsed: transfer.group.collapsed,
            });
          }
        }
        const anchor = await readTab(transfer.placeholderId);
        const grouped = await getTab(tab.id);
        const targetIndex = isPlaceholder(anchor)
          ? anchor.index - (grouped.index < anchor.index ? 1 : 0)
          : index;
        await step('Restoring video position', () => chrome.tabs.move(tab.id, { index: targetIndex }));
      }
      // Do not activate the returned tab: the user's selection stays untouched.
    }
    await restoreTabSound(transfer);
    const latest = await readTab(transfer.placeholderId);
    if (isPlaceholder(latest)) await chrome.tabs.remove(latest.id);
    workspace.transfer = null;
    await persist();
    return await readTab(tab.id);
  }

  async function finishSession(options) {
    await returnTab(options);
    if (!workspace) return;
    workspace = null;
    await chrome.storage.local.remove(JOURNAL_KEY);
  }

  async function discardUnstartedWorkspace() {
    const windowId = workspace?.windowId;
    if (windowId == null || workspace?.transfer) return;
    // Remove only our progress page, preserving any user-added tabs.
    await removeProgressTabs(windowId);
  }

  return {
    get windowId() { return workspace?.windowId ?? null; },
    get transfer() { return workspace?.transfer ?? null; },
    async create(sourceWindowId) {
      if (workspace) throw new Error('Return the previous preparation tab before starting again.');
      const source = await chrome.windows.get(sourceWindowId);
      const window = await chrome.windows.create({
        url: chrome.runtime.getURL('preparation/progress.html'),
        type: 'normal', focused: false, width: 720, height: 560,
        incognito: Boolean(source.incognito),
      });
      workspace = { windowId: window.id, transfer: null };
      await persist();
      return window.id;
    },
    async moveTabToPreparationWindow(tabId, sourceWindowId, expectedUrl) {
      const canMove = tab => tab.windowId === sourceWindowId && !tab.active && !tab.pinned &&
        tab.url === expectedUrl && (!tab.pendingUrl || tab.pendingUrl === expectedUrl);
      const tab = await getTab(tabId);
      if (!canMove(tab)) return false;
      const group = tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId) : null;
      const url = new URL(chrome.runtime.getURL('preparation/placeholder.html'));
      url.searchParams.set('tabId', String(tab.id));
      url.searchParams.set('url', tab.url);
      const placeholder = await step('Creating placeholder', () => chrome.tabs.create({
        windowId: sourceWindowId, active: false, url: url.href,
      }));
      workspace.transfer = {
        tabId, videoId: getYouTubeVideoId(tab.url), placeholderId: placeholder.id, sourceWindowId, index: tab.index, group,
      };
      await persist();
      if (tab.groupId >= 0) await step('Adding placeholder to group', () => chrome.tabs.group({ tabIds: placeholder.id, groupId: tab.groupId }));
      const anchor = await getTab(tabId);
      const placed = await getTab(placeholder.id);
      await step('Positioning placeholder', () => chrome.tabs.move(placeholder.id, { index: anchor.index - (placed.index < anchor.index ? 1 : 0) }));
      // Recheck after creating the placeholder: a tab selected meanwhile belongs
      // to the user and must stay in their window.
      const current = await getTab(tabId);
      if (!canMove(current)) return false;
      // Page autoplay can precede the first player script. Journal ownership
      // before muting so worker recovery can also restore the tab's sound.
      if (!current.mutedInfo?.muted) {
        workspace.transfer.mutedForPreparation = true;
        await persist();
        await step('Muting preparation tab', () => chrome.tabs.update(tabId, { muted: true }));
      }
      // Leave the source group explicitly rather than relying on a cross-window
      // move to ungroup the video. The placeholder preserves its group and
      // position while ungroup() moves the video out.
      if (current.groupId >= 0) {
        workspace.transfer.returnWindowId = sourceWindowId;
        await persist();
        if (!canMove(await getTab(tabId))) {
          // No ungroup took place. Cleanup only needs to undo the mute and placeholder.
          delete workspace.transfer.returnWindowId;
          return false;
        }
        await step('Removing video from source group', () => chrome.tabs.ungroup(tabId));
      }
      // Muting and ungrouping both yield to the user. Recheck just before moving.
      if (!canMove(await getTab(tabId))) return false;
      await step('Moving video to preparation window', () => chrome.tabs.move(tabId, { windowId: workspace.windowId, index: -1 }));
      // Selecting a discarded tab in an unfocused window can leave it unloaded.
      // Start its navigation explicitly before activation instead of spending
      // the whole preparation deadline waiting for a visibility-triggered load.
      const moved = await getTab(tabId);
      if (moved.windowId !== workspace.windowId || moved.url !== current.url ||
          (moved.pendingUrl && moved.pendingUrl !== current.url)) return false;
      if (moved.discarded) {
        await step('Waking sleeping video', () => chrome.tabs.reload(tabId));
      }
      await step('Activating preparation video', () => chrome.tabs.update(tabId, { active: true }));
      return true;
    },
    async replaceTabId(addedTabId, removedTabId) {
      if (workspace?.transfer?.tabId !== removedTabId) return;
      workspace.transfer.tabId = addedTabId;
      await persist();
    },
    returnTab,
    finishSession,
    discardUnstartedWorkspace,
    removeProgressTabs,
    async recover() {
      const saved = await chrome.storage.local.get(JOURNAL_KEY);
      workspace = saved[JOURNAL_KEY] ?? null;
      if (!workspace) return;
      const recoveredWindowId = workspace.windowId;
      await finishSession({ recovering: true });
      // The run state itself cannot survive a service-worker restart. Remove
      // only our stale progress page; leave any user-added tabs alone.
      await removeProgressTabs(recoveredWindowId);
    },
  };
}

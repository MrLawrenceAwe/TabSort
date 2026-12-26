import { broadcastSnapshotUpdate } from '../tab-snapshot.js';
import { deriveSortState } from './derive-state.js';
import {
  getGroupOtherTabsBySite,
  getOrderedWindowTabs,
  listTabRecords,
  setSortState,
} from '../windows/tracked-window-store.js';

export function updateSortStateAndBroadcast() {
  const records = listTabRecords();
  const derivedState = deriveSortState(records, {
    groupOtherTabsBySite: getGroupOtherTabsBySite(),
    orderedWindowTabs: getOrderedWindowTabs(),
  });
  setSortState(derivedState);
  broadcastSnapshotUpdate();
}

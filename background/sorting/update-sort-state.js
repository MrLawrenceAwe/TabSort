import { broadcastSnapshotUpdate } from '../tab-snapshot.js';
import { invalidateSortState } from '../windows/tracked-window-store.js';

export function updateSortStateAndBroadcast() {
  invalidateSortState();
  broadcastSnapshotUpdate();
}

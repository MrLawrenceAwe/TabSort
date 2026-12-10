import { isPreparationCandidate } from '../../shared/tabs/preparation-eligibility.js';
import { deriveSortState } from '../../background/sorting/derive-state.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getOrganisedBadgeText,
  isOrganisedBadgeEligible,
  shouldShowOrganiseButton,
  shouldShowTikTokPipOption,
} from '../../popup/controls-view.js';
import { createSortSummary } from '../../shared/sorting/summary.js';

test('shows the organise button when ready videos are behind other tabs', () => {
  const sortSummary = createSortSummary({
    sortableCount: 2,
    readyCount: 2,
    readyTabsLeadInOrder: false,
  });

  assert.equal(shouldShowOrganiseButton(sortSummary), true);
});

test('organise button hides for an organised layout and fewer than two ready tabs', () => {
  assert.equal(shouldShowOrganiseButton(createSortSummary({
    readyCount: 1, tabOrderMatchesPlan: false,
  })), false);
  assert.equal(shouldShowOrganiseButton(createSortSummary({
    readyCount: 2, sortableCount: 2, tabOrderMatchesPlan: true,
  })), false);
});

test('identifies ready tabs that are already in their intended order', () => {
  const partiallyReadyInOrder = createSortSummary({
    readyCount: 2,
    sortableCount: 3,
    readyTabsLeadInOrder: true,
  });

  assert.equal(isOrganisedBadgeEligible(partiallyReadyInOrder, false), true);
  assert.equal(getOrganisedBadgeText(false), 'Ready tabs already in order');
  assert.equal(getOrganisedBadgeText(true), 'YouTube tabs organised');
  assert.equal(isOrganisedBadgeEligible(createSortSummary({ readyCount: 1 }), false), false);
});


test('organise stays hidden for an ordered layout with a waiting video and returns when other tabs need moving', () => {
  const records = [1, 2].map((id, index) => ({ id, index, url: `https://www.youtube.com/watch?v=${id}`,
    loadState: 'loaded', remainingSecondsStale: false, videoDetails: { remainingSeconds: id * 60 } }));
  records.push({ id: 3, index: 2, url: 'https://www.youtube.com/watch?v=3',
    loadState: 'discarded', remainingSecondsStale: true });
  const otherSite = { id: 4, index: 3, url: 'https://example.com' };
  const ordered = deriveSortState(records, { orderedWindowTabs: [...records, otherSite] });
  assert.equal(ordered.sortSummary.readyCount, 2);
  assert.equal(ordered.sortSummary.readyTabsLeadInOrder, true);
  assert.equal(ordered.isYouTubeLayoutOrganised, false);
  assert.equal(shouldShowOrganiseButton(ordered.sortSummary), false);

  const misplacedPage = deriveSortState(records, { orderedWindowTabs: [
    ...records, otherSite, { id: 5, index: 4, url: 'https://www.youtube.com/' },
  ] });
  assert.equal(misplacedPage.sortSummary.readyTabsLeadInOrder, true);
  assert.equal(shouldShowOrganiseButton(misplacedPage.sortSummary), true);
});

test('selected videos do not raise the TikTok option above its preparation threshold', () => {
  const records = Array.from({ length: 8 }, (_, index) => ({
    loadState: 'discarded', remainingSecondsStale: true, isActive: index === 0,
  }));
  assert.equal(shouldShowTikTokPipOption(records.filter(isPreparationCandidate).length), false);
  records[0].isActive = false;
  assert.equal(shouldShowTikTokPipOption(records.filter(isPreparationCandidate).length), true);
});

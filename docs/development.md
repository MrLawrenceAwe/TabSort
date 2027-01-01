# Developing TabSort

## Checks and packaging

Choose the smallest check that exercises the change. For changes across several
areas, combine focused checks or use the full suite.

| Change | Command | Coverage |
| --- | --- | --- |
| Documentation, naming or cleanup | `npm run check:static` | Lint, syntax, local imports and release resources |
| Internal logic | `npm test -- tests/background/auto-preparation-runner.test.js` | Only the specified Node test files. Substitute the files relevant to the change. |
| General local verification | `npm run check` | Build, static checks and all Node tests |
| Popup behaviour | `npm run check:popup` | Build, popup and related Node tests, extension smoke and responsiveness browser tests |
| Auto-Prepare behaviour | `npm run check:prepare` | Build, preparation and related Node tests, browser tests for preparation, recovery and discarded tabs |
| Major refactor | `npm run check:full` | General verification and all browser tests |
| Release | `npm run package` | Full suite followed by creation of `release/tabsort-v<version>.zip` |

The first three options run without Chromium. Install the browser once with
`npx playwright install chromium` for the remaining options. The focused commands
use temporary profiles. To rerun an individual browser scenario after building,
use a Playwright filter such as `npm run test:e2e -- sorting.spec.js`.
`npm run test:e2e` alone runs all browser tests against the existing build.

Use Node tests for queue timing, retries, and races that fixtures can reproduce.
Reserve browser tests for behaviour that depends on Chromium or communication
between extension components. For example, the live-stream unit test checks
player detection. The browser test checks that a run started from the popup
finishes with the stream skipped and playback paused.

`npm run build` bundles the isolated YouTube runtime into `dist/content-runtime.js`.
Lint and syntax checks share exclusions in `scripts/check-scope.mjs`. Only lint
excludes `dist/`. The static check validates the existing bundle without rebuilding it.
`npm run validate:release` checks versions, worker and popup declarations, and
resources referenced by the extension.

CI runs the package command once per job, verifies the committed bundle matches
the build, and uploads the ZIP. Failed checks upload available Playwright traces
from `test-results/`.

## Code organisation

- `background/windows/` owns the single tracked-window store and window lifecycle.
- `background/tabs/` owns Chrome tab operations, records, reconciliation, and listeners.
- `background/playback/` owns the bounded content-script metric-request transport
  used by normal collection, plus playback update derivation and application shared
  with preparation.
- `background/sorting/` builds tab orders and derives sorting state.
- `background/messaging/` routes extension messages and handles tab commands and page events.
- `background/auto-preparation/` owns queue execution, the preparation workspace,
  placeholder projection, run state, and the session cache. `silent-playback.js`
  uses one bounded main-world call per poll. `readMetrics()` initializes muted
  playback when needed and returns verified paused media metrics, live status
  or null. Stop runs separately.
- `content/youtube/` collects page metadata and playback evidence. `page/entry.js`
  bootstraps the controller; `metadata/` and `media/` own their observers.
- `popup/` contains the controller, state store, runtime clients, DOM elements, and views.
- `preparation/` contains the progress page and the moved video's placeholder page.
- `shared/` contains message contracts, preferences, URL helpers, sorting summaries,
  tab readiness and guidance policies, and preparation progress formatting.
- `tests/background/`, `tests/youtube/`, `tests/popup/`, and `tests/shared/` cover
  their corresponding runtime boundaries.
- Preparation runner tests cover queue timing and restoration; service tests cover
  cancellation, playback failures, and cache recovery. The performance suite checks
  large queues and progress payload sizes.
- `tests/e2e/` separates extension smoke, auto-preparation, sorting, responsiveness,
  and discarded-workspace scenarios. `fixtures/extension.js` provides the shared
  persistent browser context, service worker, and extension ID for feature suites.
  The discard scenario copies `fixtures/discard-runner.js` into its temporary
  extension, preserving relative imports, and supplies its result endpoint through
  a separate JSON file. The runner receives the same lint and syntax checks as source.

## Tab records and playback contracts

Store reads and writes take defensive copies; mutation uses explicit write functions
and the explicitly named `getMutableTabRecord()` and `getOrCreateMutableTabRecord()`
accessors. Tab event bursts reconcile once per window and batch
playback collection by unique tab ID.

Tab records use `loaded`, `loading`, and `discarded` load states. `loadedAt` records
an observed completion after loading or discarding. `transitionStartedAt` starts a
grace period for video transitions on both watch and Shorts pages. Video identity
ignores extra URL parameters.

`videoDetails.remainingSeconds` is video duration minus playback position,
independent of playback speed; `remainingSecondsStale` marks unreliable readings.
`browserTitle` retains Chrome's title separately from page metadata so sleeping
tabs remain identifiable after worker suspension or window changes.

Playback messages distinguish `metadataDurationSeconds`, `mediaDurationSeconds`,
and `positionSeconds`. Preparation supplies only media duration and explicitly selects
`durationAuthority: 'media'` when deriving playback updates. Normal collection uses
page or recorded metadata duration and checks it against media duration. Records
store `videoDetails.durationSeconds`; the metadata collector translates YouTube's external `lengthSeconds` field at the page boundary.
Content-script messages and collection own `contentScriptReady`; shared playback
updates leave it unchanged because main-world preparation reads do not establish
script readiness.

Each content observer owns its state. Navigation resets retain previous media
evidence until new media arrives; a full controller reset clears it. Numeric
configuration is separate from injected dependencies.

## Sorting

`readyTabsLeadInOrder` means ready videos occupy the front of the unpinned tab
strip in remaining-time order. Popup snapshots contain display state; the target
video order stays in the background store.

`isYouTubeLayoutOrganised` requires at least two sortable videos, all ready, and a
layout matching the complete tab-order plan. Existing Chrome groups constrain the
plan to contiguous blocks. This state does not describe grouping of other sites.
Sorting and organised-state detection share the same order builder.

Sort results report `orderChanged` only after the complete move operation succeeds.
A failed operation may have moved some tabs; those moves are not rolled back.

## Refresh and popup behaviour

Normal playback collection has a two-second deadline per tab, shared by the metric
request, missing-receiver reinjection, and retries. Expiry marks the reading
unavailable. Late responses cannot update records or start more retries, and a
failed read for a previous video cannot invalidate its successor's reading.
Preparation first initializes the player through a main-world script using
YouTube's player API: mute, play, pause 250 ms after playback or usable metadata
arrives, then restore the original mute state. Failed starts retry after one second
within the same attempt; media arriving after a failed start can still proceed to
collection.
Preparation polls awake tabs immediately, even while Chrome reports page loading.
The 500 ms interval includes read latency. Discarded tabs wait between checks. A verified
media reading can finish before unrelated requests do; its prepared snapshot
remains usable during that loading state. A new loading event invalidates it.
Preparation sample and stop scripts use `injectImmediately` so Chrome's
default `document_idle` scheduling cannot hold them behind the page load until
their two-second deadline cancels them. Missing player elements remain retryable.
The muted media element is also started when the player leaves it paused.
If the player API leaves a cold media element paused and YouTube still reports
an unstarted or cued player, preparation clicks that player's Play control before
falling back to the native media method. This allows YouTube's own control path
to initialize the source and saved position. It never toggles an already playing video.
Initialization calls `HTMLMediaElement.prototype.play` directly so an autoplay
extension's video-method override cannot reject this explicitly requested action.
Source replacement AbortErrors retry on metadata/canplay events. Timed-out script calls
receive fresh session tokens so late cleanup cannot block subsequent attempts.
Preparation reads metrics directly from the paused media in the same main-world
script, independent of content-script messaging. It verifies page and player video
identity, rejects adverts, seeking and missing metadata, then samples for stability.
Actual media metadata (HAVE_METADATA) is sufficient: a video with duration and a
restored position can be paused and read even when buffering prevents `playing`.
Stop, navigation, page exit, rejection, and a
ten-second watchdog pause the player and restore muting. Script calls are bounded
and late starts receive cleanup. Each reload creates a new playback session.
After one second without a usable reading, preparation may focus its window
once per attempt for up to three seconds. Success, Stop, and retry release focus
early; restoration checks that the user has not switched to another window.
A check made while Chrome is inactive does not consume that opportunity: the
next poll can recover as soon as Chrome becomes active again, without waiting
for the sixty-second attempt deadline and a reload.

Popup snapshot requests wait at most 250 ms for playback collection. Slower reads
continue in one shared batch per window and broadcast their results; organising
waits for fresh playback data. Controls and listeners register before the initial
request, and failed initial loads retry while the popup is open.

Table refreshes preserve keyboard focus on the same tab and action when rows move.
Focus outside the table stays in place. Disappearing actions or a change from View
to Reload do not transfer focus to a different operation.

## Preparation and recovery

Preparation candidates exclude ready, pinned, live, selected, and currently
preparing videos. The popup counts and queue filter share this predicate. The
TikTok option requires more than seven candidates.

Loading, reading, and settling share `playbackWaitTimeoutMs` (60 seconds by default)
after the video moves to the preparation window. Transfer, return, and cleanup are
outside this deadline. Once data appears, the runner samples it for a
three-second settling period so YouTube can restore saved viewing progress.
A sudden position jump or a failed read restarts settling. Videos without a
settled reading are reloaded in the preparation window and retried, for up to
three attempts. The settling loop reports named `ready`, `timedOut`, `cancelled`,
or `ineligible` outcomes; only `timedOut` retries. Closed, navigated, pinned, and live videos
are not reloaded. Each retry checks the tab identity, selection, and workspace
ownership again. Individual metric reads are capped at two seconds so a stalled
script call cannot consume the whole attempt. Each sample uses the attempt's
remaining budget. Expiry cancels the current read. Stop cancels reads and prevents retries.
An interrupted attempt clears provisional readings before the tab returns to the
tracked window so they cannot become sortable.

Progress updates continue throughout preparation. While the popup is closed,
the worker defers full window broadcasts until completion or Stop. It derives
the latest sort order on demand for commands and snapshots. An open popup
receives intermediate snapshots, including when opened during a run.

The workspace checks the expected URL, source window, selection and pin state
before ungrouping and again immediately before moving a video with
`moveTabToPreparationWindow(tabId, sourceWindowId, expectedUrl)`.
`finishSession()` returns any outstanding video and clears the recovery journal. Successful
completion removes the progress tab; stopping retains it. Placeholder projection
keeps the moved video visible in browsing-window snapshots.

The return journal uses local storage: Chrome clears session storage when an
extension reloads or updates. It records the source window, position, and group
so recovery also works if the placeholder was removed during reload. A removed
single-tab group is recreated with its original name, colour, and collapsed state.

The service attempts to discard previously sleeping tabs after preparation unless
they have been selected or navigated. A failed discard leaves the tab awake; sleeping
cache entries are saved only after Chrome confirms discard. If discard replaces
the tab ID, the placeholder action uses the replacement ID to select the video. `hasAutoPreparedTime`
allows sleeping tabs' saved readings to remain sortable. Session-cache entries use
`videoId` and `videoDetails.durationSeconds`. Reloads and updates clear this cache,
so its reader only needs the current schema.

## Preferences

Preferences use local storage. Missing keys import existing sync settings once,
keeping local values and retrying imports after read failures. Subsequent saves
do not use sync.

## Browser test policy

Responsiveness fixtures contain no media. Tests that start playback mute their
specific player before playback and verify that it remains muted. Preparation and
Stop run as separate scenarios. The preparation scenario allows 60 seconds for
setup and two sequential reads; runtime deadlines remain unchanged.

## Preview and artwork

Serve the repository locally and open `docs/preview.html` to preview the popup.
`docs/preview.js` loads the production popup markup, installs the synthetic browser
fixture from `preview-fixture.js`, and starts the production controller. The fixture
derives sort state using the extension's helper. Preview buttons do not operate
real tabs. Refresh `docs/images/popup.png`, the README screenshot, when the visible
popup changes.

`assets/icon.svg` is the source artwork for the packaged PNG icons in `assets/icons/`.
Temporary screenshots belong in ignored `output/`.

# TabSort for YouTube

[![CI](https://github.com/MrLawrenceAwe/TabSort/actions/workflows/ci.yml/badge.svg)](https://github.com/MrLawrenceAwe/TabSort/actions/workflows/ci.yml)

Chrome extension that keeps YouTube video tabs organised by the time you still have left in each video. It tracks watch and shorts tabs in the current window, gathers the remaining playback times and lets you organise tabs with ready videos first in remaining-time order.

![TabSort popup with ready and unready video tabs](docs/images/popup.png)

*Preview uses synthetic tab titles and playback times.*

## Install (unpacked)

1. Clone or download this repository.
2. Run `npm install` and `npm run build`.
3. Visit `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
4. Select the project directory.

For a packaged copy, install the test browser with `npx playwright install chromium`
and run `npm run package`. Extract the ZIP from `release/` and select the extracted
directory when loading the unpacked extension.

## Quick walkthrough

1. Open several YouTube videos in the same Chrome window.
2. Open TabSort to see remaining playback times and any tabs needing attention.
3. Choose **Auto-prepare tabs** to prepare eligible tabs while you keep browsing.
4. Choose **Organise tabs** to sort the available videos.

See [the usage guide](docs/usage.md) for sleeping tabs, session recovery and Stop behaviour.

## Engineering highlights

- Separates the extension worker, YouTube content runtime, popup and preparation queue.
- Uses a session journal to return tabs after worker interruption and caches prepared playback readings.
- Tests cover sorting, browser events, playback evidence and tab-group restoration.

## Development

Use Node.js 22+ and run `npm ci` once. The default `npm run check` builds the
extension and runs static checks and Node tests without launching a browser.
Use `npm run check:static` for documentation and naming changes.

Install Chromium with `npx playwright install chromium` before running browser
checks. Use `npm run check:popup` or `npm run check:prepare` for focused changes.
For major refactors, use `npm run check:full`. CI and `npm run package` run the
full suite before creating a ZIP.

See [choosing checks and packaging](docs/development.md#checks-and-packaging).

For a synthetic popup preview without installing the extension, serve the repository with `python3 -m http.server 8766 --bind 127.0.0.1` and open `/docs/preview.html`. The preview reuses the popup markup with fixed synthetic data and mock browser APIs; its buttons do not operate real tabs.

## Permissions and privacy

TabSort performs all processing locally and does not send browsing data to a server.

- `tabs` reads tab URLs and positions, activates or reloads a requested tab, and reorders tabs.
  Tab URLs are inspected locally to distinguish YouTube pages from other tabs.
  Enabling “Keep other tabs from the same site together” also uses other tabs’ hostnames
  to arrange them by site.
- `tabGroups` moves existing groups intact when sorting, preserving their membership and appearance.
- `alarms` refreshes eligible playback information periodically while the extension service
  worker is available.
- `scripting` reinjects the bundled YouTube runtime if Chrome reports that a tab has no content
  script receiver.
- `webNavigation` detects YouTube single-page navigation reliably.
- `storage` saves preferences locally. Existing sync preferences are imported once; saved
  local values take precedence. Session storage caches prepared video IDs, titles,
  durations, remaining times, and sleeping status. These cached readings survive worker
  suspension and clear when Chrome restarts. Local storage keeps a recovery journal
  with the YouTube video ID, tab and window IDs, the original tab position, and group details. The journal
  survives browser restarts and extension reloads and is removed when the preparation
  session finishes. See [session recovery](docs/usage.md#session-recovery).
- The YouTube host permission limits page inspection and content-script execution to
  `youtube.com`.

No analytics, advertising SDKs, remote code, or external network services are included.

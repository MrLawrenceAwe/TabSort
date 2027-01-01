# Using TabSort

## Prepare and organise tabs

1. Open several YouTube watch or Shorts pages in one Chrome window.
2. Open TabSort to see their remaining times. Remaining time is the video duration minus your current position, regardless of playback speed. Ready video rows are highlighted.
3. Choose **Auto-prepare tabs** to read times for eligible videos in a separate window while you keep browsing.
4. Choose **Organise tabs** to arrange tabs with ready videos first in remaining-time order.

Auto-prepare handles one video at a time. A temporary placeholder preserves its
position and Chrome tab group; the original video returns without changing your
selected tab. Ready, pinned, live, and currently selected tabs are skipped. TabSort
allows up to one minute per attempt and automatically reloads timed-out videos
for two more attempts before skipping them. Retry progress shows the current
attempt. Successfully prepared videos keep their remaining times while sleeping.
TabSort mutes the tab before moving or waking it and releases its own mute when
the video returns. It briefly starts the player muted, pauses it shortly after playback
or usable metadata becomes available, and restores its original mute setting. It
then checks the saved viewing position before keeping the remaining time. Videos blocked by sign-in, errors,
or other required interaction may still be skipped after all attempts.
If initialization stalls for one second, TabSort briefly brings its preparation
window forward (up to three seconds), then returns focus to your previous window.
It leaves focus alone if you switch windows yourself during that interval.
Chrome closes the TabSort toolbar popup if it is open during the focus switch.
A video you pin during preparation returns pinned, outside its former group.

The optional **Open TikTok picture-in-picture during auto-prepare** setting appears
only when more than seven eligible tabs still need preparation. When enabled, it asks
the locally installed TikTok Picture-in-Picture extension to reuse or create a
TikTok tab and start automatic PiP. Preparation still starts if TikTok or playable
media is unavailable.

## Read the popup

The **Remaining** column shows a time or explains why one is unavailable:
**Sleeping**, **Loading tab**, **Loading video**, **Needs viewing**, or
**Couldn’t read time**. Follow the **View tab** or **Reload tab** action when shown.
Viewing a background tab once can let Chrome expose an accurate remaining time.
The backlog summary labels partial totals as **known remaining** and lists how many
video times are unavailable. Totals include usable cached sleeping times and exclude
readings still undergoing auto-preparation.

TabSort attempts to return sleeping tabs to sleep after preparation, unless you
have selected or navigated the tab. If Chrome confirms it is sleeping, a
successfully prepared tab shows **Auto-prepared · sleeping** beside its recorded
time. If Chrome cannot put it back to sleep, it stays awake. Awake readings and live
status refresh while the popup is open, periodically in the background, and before
organising. A timed-out read retries on the next refresh. If a previously ready
video is still being checked when you organise, TabSort leaves the tabs in place
and asks you to retry. Sleeping prepared readings stay cached.

The organise button and site-grouping option appear when at least two eligible
videos have known times and organising would move tabs. **Ready tabs already in
order** means the ready videos are in place. The readiness count stays visible
while some videos still need times. **YouTube tabs organised** confirms all
sortable videos have known times and the layout is in order.

## Sorting and Chrome groups

YouTube tabs move to the front of the unpinned tab strip, with tracked videos first.
Enable **Keep other tabs from the same site together** to also group other pages
by site.

Existing Chrome tab groups stay together and retain their names, colours, and
collapsed state. A group is placed by its first video in the requested order, and
its videos are sorted within the group. Mixed groups keep their other pages with
their videos, so the global time order can differ across groups.

## Stop or close preparation

Preparation continues when the toolbar popup closes. The preparation window has
a progress tab with counts and a **Stop** button. Successful completion closes
that progress tab; Chrome closes the window if it is then empty. A stopped run
keeps the progress tab so you can read its status.

**Stop auto-prepare** in the popup, **Stop** in the progress page, and **Stop and
return video** in the placeholder return the current video before ending the run.
Switching tabs in your browsing window does not stop preparation. Selecting a
different tab inside the preparation window stops it and returns the video.

Use Stop before closing the preparation window. Closing the window also closes
its current video; the placeholder can reopen the original URL, but cannot
restore that page’s state.

## Session recovery

Prepared times survive window changes and extension-worker suspension within the
browser session. Awake saved times are used only when newer playback data is
unavailable. Waking, reloading, navigating, or closing a tab invalidates its saved
result. Restarting Chrome clears the session cache.

After a worker restart or extension reload, TabSort uses its saved local journal to return
an outstanding video. If the saved video ID is missing, the tab shows a different
video, or another page is loading, TabSort leaves the tab in place and keeps any
placeholder available to reopen the original video.
If its original window was closed, the video remains safely
in the preparation window. The toolbar's preparation badge and title reset when
the worker restarts.

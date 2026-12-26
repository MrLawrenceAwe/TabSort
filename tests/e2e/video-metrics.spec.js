import { expect, test } from './fixtures/extension.js';
import { silentWav } from './fixtures/media.js';

const source = seconds => 'data:audio/wav;base64,' + silentWav(seconds).toString('base64');
const video = `<video muted preload="auto" src="${source(10)}"></video>`;

test('a new watch video can become ready with retained duration markup', async ({ context, extensionId }) => {
  await context.route('https://www.youtube.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<title>First</title><meta itemprop="duration" content="PT10S">
      <script>var ytInitialPlayerResponse={"videoDetails":{"videoId":"first","lengthSeconds":"10"}}</script>
      <div id="movie_player">${video}</div>`,
  }));
  const page = await context.newPage();
  await page.goto('https://www.youtube.com/watch?v=first');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  const time = popup.locator('td.remaining-time');
  await expect(time).toHaveText('0m 10s');
  await page.evaluate(src => {
    history.pushState({}, '', '/watch?v=second');
    document.title = 'Second';
    document.querySelector('video').src = src;
    window.dispatchEvent(new Event('yt-navigate-finish'));
  }, source(20));
  await expect(page.locator('video')).toHaveJSProperty('muted', true);
  await expect(page.locator('video')).toHaveJSProperty('duration', 20);
  await popup.reload();
  await expect(time).toHaveText('0m 20s');
});

test('an offscreen active Short takes precedence over a hidden preload', async ({ context, extensionId }) => {
  await context.route('https://www.youtube.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<title>Short</title><meta itemprop="duration" content="PT10S">
      <ytd-reel-video-renderer hidden>${video}</ytd-reel-video-renderer>
      <ytd-reel-video-renderer is-active style="position:absolute;top:200vh">${video}</ytd-reel-video-renderer>`,
  }));
  const page = await context.newPage();
  await page.goto('https://www.youtube.com/shorts/example');
  await page.waitForFunction(() => [...document.querySelectorAll('video')].every(v => v.muted && v.readyState >= 2));
  await page.locator('[is-active] video').evaluate(v => { v.currentTime = 7; });
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await expect(popup.locator('td.remaining-time')).toHaveText('0m 3s');
});

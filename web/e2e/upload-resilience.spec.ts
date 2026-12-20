import { test, expect, chromium } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAKE_CAMERA, demoEvent, incompressibleJpeg, joinCamera, localCount, nextShotsAre, photoCount } from './camera';

// The camera on a weak connection (December 2026: 11 photos left on 3 phones at one event):
// small pieces, several at once, one bad capture not holding up the rest, and Background Sync
// finishing the queue after the tab is closed. Real camera page, real dev server, real Chromium.
test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium fake camera and Background Sync.');
test.use(FAKE_CAMERA);
test.setTimeout(150_000);

let event: Awaited<ReturnType<typeof demoEvent>>;
let shots: Record<string, Buffer>;
test.beforeAll(async () => {
  // Three different ~2.4 MB photos: three pieces each at the camera's 1 MB size.
  shots = {};
  for (const n of [1, 2, 3]) shots[`/resilience-${n}.jpg`] = await incompressibleJpeg(2000);
});
test.beforeEach(async ({ request, baseURL }) => { event = await demoEvent(request, baseURL); });
test.afterEach(async () => { await event.remove(); });

test('pieces of about 1 MB, up to three in flight at once', async ({ page, request }) => {
  const sizes: number[] = [];
  let inFlight = 0; let most = 0;
  await page.route('**/api/photos/chunk', async (route) => {
    sizes.push(route.request().postDataBuffer()?.length ?? 0);
    inFlight++; most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 800));   // a slow link, so uploads overlap
    try { await route.continue(); } finally { inFlight--; }
  });
  const shutter = await joinCamera(page, event.code, 'Piece size guest');
  await nextShotsAre(page, shots);
  for (let i = 0; i < 3; i++) { await shutter.click(); await expect(shutter).toBeEnabled(); }
  await expect.poll(() => photoCount(request, event.code), { timeout: 60_000 }).toBe(3);
  expect(Math.max(...sizes)).toBeLessThan(1024 * 1024 + 4096);   // one piece plus its multipart fields
  expect(sizes.length).toBeGreaterThanOrEqual(9);
  expect(most).toBe(3);
});

test('a capture that keeps failing does not hold up the ones behind it', async ({ page, request }) => {
  let failing = '';
  await page.route(/\/api\/photos(\/chunk|\/complete)?$/, async (route) => {
    const id = route.request().headers()['x-capture-id'];
    if (!failing && id) failing = id;
    // A dropped connection — what weak signal does to one capture. (A 5xx is deliberately different:
    // it says the SERVER is struggling, and pauses the whole queue for 20 s.)
    if (id === failing) await route.abort('connectionreset');
    else await route.continue();
  });
  // When the camera gives up on a capture it reports 'gave-up'. Stepping aside means the others land
  // while the failing one is still being retried — not merely eventually, once it has given up.
  let gaveUpAt = 0;
  await page.route('**/api/client-error', async (route) => {
    if (!gaveUpAt && (route.request().postData() ?? '').includes('gave-up')) gaveUpAt = Date.now();
    await route.fulfill({ status: 204 });
  });
  const shutter = await joinCamera(page, event.code, 'Step aside guest');
  await nextShotsAre(page, shots);
  for (let i = 0; i < 3; i++) { await shutter.click(); await expect(shutter).toBeEnabled(); }
  await expect.poll(() => photoCount(request, event.code), { timeout: 60_000 }).toBe(2);
  expect(gaveUpAt, 'the others only went once the failing capture had given up').toBe(0);
  expect(await localCount(page, 'snapdini-captures', 'queue')).toBe(1);   // the failing one, kept

  await page.unroute(/\/api\/photos(\/chunk|\/complete)?$/);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => photoCount(request, event.code), { timeout: 60_000 }).toBe(3);
  await expect.poll(() => localCount(page, 'snapdini-captures', 'queue')).toBe(0);
});

test('a shot left offline in a closed tab is sent by Background Sync', async ({ request, baseURL }) => {
  // A persistent (on-the-record) profile in full Chromium: Chrome disables Background Sync in
  // off-the-record profiles (Playwright's ordinary contexts, and a guest's incognito tab), and the
  // stripped headless shell has none at all.
  const profile = mkdtempSync(join(tmpdir(), 'snapdini-bgsync-'));
  const context = await chromium.launchPersistentContext(profile, { ...FAKE_CAMERA, ...FAKE_CAMERA.launchOptions, baseURL, channel: 'chromium',
    // Chrome grants this by default; Playwright denies whatever is not listed.
    permissions: [...FAKE_CAMERA.permissions, 'background-sync'] });
  try {
    const page = await context.newPage();
    const shutter = await joinCamera(page, event.code, 'Closed tab guest');
    await nextShotsAre(page, { '/resilience-1.jpg': shots['/resilience-1.jpg'] });
    await page.evaluate(() => navigator.serviceWorker.ready);
    // Playwright's offline switch cuts the PAGE's network only — not the worker's, and not what
    // Chrome's sync scheduler watches. So: the page cannot send the shot, and is then closed; the
    // camera registers the sync on the way out, Chrome sees a network and fires it, and only the
    // worker, reading the shot back out of IndexedDB, can be what delivers it.
    await context.setOffline(true);
    await shutter.click();
    await expect.poll(() => localCount(page, 'snapdini-captures', 'queue')).toBe(1);
    expect(await photoCount(request, event.code)).toBe(0);
    await page.close({ runBeforeUnload: true });   // the browser's normal close: the page is hidden, then unloaded
    await context.setOffline(false);                // and the guest is back in signal
    await expect.poll(() => photoCount(request, event.code), { timeout: 60_000 }).toBe(1);
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
});

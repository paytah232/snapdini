import { test, expect } from '@playwright/test';
import { FAKE_CAMERA, demoEvent, devEvidence, incompressibleJpeg, joinCamera, localCount, nextShotsAre, photoCount } from './camera';

// This spec owns disposable dev fixtures and reads only the dev database.
test.skip(({ browserName }) => browserName !== 'chromium', 'Uses Chromium fake camera devices.');
test.use(FAKE_CAMERA);
test.setTimeout(120_000);
let image: Buffer;
let event: Awaited<ReturnType<typeof demoEvent>>;
const evidence = (captureId: string) => devEvidence(event.code, captureId);

test.beforeAll(async () => {
  // Valid, deliberately incompressible JPEG of several pieces.
  image = await incompressibleJpeg(2200);
  expect(image.length).toBeGreaterThan(5 * 1024 * 1024);
});
test.beforeEach(async ({ request, baseURL }) => { event = await demoEvent(request, baseURL); });
test.afterEach(async () => { await event.remove(); });

test('rejected chunk, retry, stored photo and lost journal acknowledgement share one capture trail', async ({ page, request }) => {
  let captureId = '';
  let rejectedChunk = false;
  let lostJournalReply = false;
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/photos/chunk', async route => {
    const original = route.request().postDataBuffer();
    if (!rejectedChunk && route.request().headers()['x-upload-index'] === '0' && original) {
      captureId = route.request().headers()['x-capture-id'];
      const source = original.toString('latin1');
      const invalid = source.replace(/(name="index"\r\n\r\n)0(\r\n)/, '$1-1$2');
      expect(invalid).not.toBe(source);
      rejectedChunk = true;
      await route.continue({ postData: Buffer.from(invalid, 'latin1') });
    } else await route.continue();
  });
  await page.route('**/api/photos/evidence', async route => {
    const body = route.request().postDataJSON();
    const response = await route.fetch();
    if (!lostJournalReply && response.ok() && body.events.some((event: { stage: string }) => event.stage === 'server_acknowledged')) {
      lostJournalReply = true; // Server kept the evidence; the phone must retry the same event IDs.
      await route.abort('failed');
    } else await route.fulfill({ response });
  });
  const shutter = await joinCamera(page, event.code, 'Evidence browser guest');
  await nextShotsAre(page, { '/evidence-fixture.jpg': image });
  await shutter.click();
  await expect.poll(() => photoCount(request, event.code), { timeout: 45_000 }).toBe(1);
  await expect.poll(() => localCount(page, 'snapdini-captures', 'queue')).toBe(0);
  expect(rejectedChunk).toBe(true);
  await expect.poll(() => lostJournalReply).toBe(true);
  await expect.poll(() => evidence(captureId).some(row => row.source === 'server' && row.stage === 'chunk_rejected'
    && row.reason === 'invalid_chunk_index' && row.httpStatus === 400)).toBe(true);
  await expect.poll(() => evidence(captureId).some(row => row.source === 'server' && row.stage === 'server_stored')).toBe(true);
  await expect.poll(() => evidence(captureId).some(row => row.source === 'client' && row.stage === 'server_acknowledged')).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => localCount(page, 'snapdini-capture-evidence', 'events'), { timeout: 20_000 }).toBe(0);
  const trail = evidence(captureId);
  expect(trail.some(row => row.source === 'client' && row.stage === 'local_saved')).toBe(true);
  expect(trail.some(row => row.source === 'client' && row.stage === 'upload_failed' && row.httpStatus === 400)).toBe(true);
  expect(trail.filter(row => row.source === 'client' && row.stage === 'server_acknowledged')).toHaveLength(1);
  expect(await photoCount(request, event.code)).toBe(1);
  expect(errors).toEqual([]);
});

// Shared by the specs that drive the real guest camera against the dev stack.
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const FAKE_CAMERA = {
  launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] },
  permissions: ['camera', 'microphone'], serviceWorkers: 'allow' as const,
};

/** A valid JPEG that does not compress, about `side`² × 0.6 bytes at quality 95. */
export async function incompressibleJpeg(side: number): Promise<Buffer> {
  const require = createRequire(new URL('../../app/package.json', import.meta.url));
  const sharp = require('sharp');
  return sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 } })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
}

/** A disposable demo event on the dev stack, deleted by the returned function. */
export async function demoEvent(request: APIRequestContext, baseURL: string | undefined) {
  expect(new URL(baseURL!).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const response = await request.post('/api/events/demo');
  expect(response.ok()).toBeTruthy();
  const event = await response.json() as { joinCode: string; organizerCode: string };
  return { code: event.joinCode, remove: async () => expect((await request.delete(`/api/events/${event.joinCode}`, {
    headers: { 'x-organizer-code': event.organizerCode } })).status()).toBe(200) };
}

/** Join as a guest and wait for a live viewfinder. Returns the shutter. */
export async function joinCamera(page: Page, code: string, name = 'Browser guest') {
  await page.goto(`/join/${code}`);
  await page.locator('#join-name').fill(name);
  await page.getByRole('button', { name: 'Join & open camera' }).click();
  const shutter = page.getByRole('button', { name: 'Take photo', exact: true });
  await expect(shutter).toBeEnabled();
  await expect.poll(() => page.locator('.viewfinder video').evaluate((video: HTMLVideoElement) => video.videoWidth)).toBeGreaterThan(0);
  return shutter;
}

/** The next shots the camera takes are these fixtures (served at the given same-origin paths),
 *  in order, instead of the fake device's frame. */
export async function nextShotsAre(page: Page, fixtures: Record<string, Buffer>) {
  for (const [path, body] of Object.entries(fixtures))
    await page.route(`**${path}`, (route) => route.fulfill({ contentType: 'image/jpeg', body }));
  await page.evaluate(async (paths) => {
    const queue = await Promise.all(paths.map(async (p) => (await fetch(p)).blob()));
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (queue.length && type === 'image/jpeg' && this.width > 500) callback(queue.shift()!);
      else original.call(this, callback, type, quality);
    };
  }, Object.keys(fixtures));
}

export const photoCount = async (request: APIRequestContext, code: string) =>
  ((await (await request.get(`/api/events/${code}`)).json()) as { photoCount: number }).photoCount;

export async function localCount(page: Page, database: string, store: string) {
  return page.evaluate(async ({ database, store }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(database);
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    if (!db.objectStoreNames.contains(store)) { db.close(); return 0; }
    const count = await new Promise<number>((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).count();
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    }); db.close(); return count;
  }, { database, store });
}

/** The dev database's evidence rows for one capture. */
export function devEvidence(code: string, captureId: string): { source: string; stage: string; reason: string | null; httpStatus: number | null }[] {
  expect(captureId).toMatch(/^[a-f0-9-]{36}$/);
  const query = `SELECT coalesce(json_agg(json_build_object('source',source,'stage',stage,'reason',reason,'httpStatus',http_status)),'[]'::json)
    FROM capture_evidence WHERE capture_id='${captureId}' AND event_id=(SELECT id FROM events WHERE join_code='${code}')`;
  return JSON.parse(execFileSync('docker', ['exec', 'snapdini-dev-db', 'psql', '-U', 'snapdini', '-d', 'snapdini', '-Atc', query], { encoding: 'utf8' }));
}

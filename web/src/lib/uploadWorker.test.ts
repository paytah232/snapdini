// @vitest-environment node
// Node, not jsdom: a worker has no DOM, and jsdom's FormData refuses the (Node) Blob that
// fake-indexeddb's structured clone hands back — a two-realm problem a real worker cannot have.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { getProgress, listAllCaptures, putCapture, saveProgress, type StoredCapture } from './captureStore';
import { drainQueue, installUploadSync, UPLOAD_SYNC_TAG, UPLOADED_MESSAGE } from './uploadWorker';
import CAMERA from './components/Camera.svelte?raw';
import MAIN_SW from '../service-worker.ts?raw';

const PHOTO_ID = '11111111-2222-3333-4444-555555555555';
const capture = (id: string, x: Partial<StoredCapture> = {}): StoredCapture => ({
  id, joinCode: 'TEST1234', sessionToken: 'guest-token', blob: new Blob(['photobytes']), mediaType: 'photo', ext: 'jpg',
  createdAt: 1000, capturedAt: 999, ...x });
const ok = () => new Response(JSON.stringify({ photosRemaining: 5, photoId: PHOTO_ID }), { status: 201 });

type Call = { url: string; init: RequestInit };
function server(answer: (url: string, init: RequestInit, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url); const i = init ?? {};
    calls.push({ url: u, init: i });
    if (u === '/api/photos/evidence') {
      const body = JSON.parse(String(i.body));
      return new Response(JSON.stringify({ accepted: body.events.map((e: { id: string }) => e.id) }));
    }
    return answer(u, i, calls.filter((c) => c.url !== '/api/photos/evidence').length);
  });
  return { fetch: fn as unknown as typeof fetch, calls: () => calls.filter((c) => c.url !== '/api/photos/evidence') };
}
const deps = (f: typeof fetch) => ({ fetch: f, now: () => Date.now(), connection: null });

beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('the background uploader', () => {
  it('sends a small shot whole, with the capture id and the shutter time, then removes the local copy', async () => {
    await putCapture(capture('capture-01'));
    const s = server(() => ok());
    const r = await drainQueue(deps(s.fetch));
    expect(r.sent).toEqual(['capture-01']);
    const [call] = s.calls();
    expect(call.url).toBe('/api/photos');
    const form = call.init.body as FormData;
    expect(form.get('captureId')).toBe('capture-01');
    expect(form.get('sessionToken')).toBe('guest-token');
    expect(form.get('capturedAt')).toBe('999');
    expect((call.init.headers as Record<string, string>)['X-Capture-Id']).toBe('capture-01');
    expect(await listAllCaptures()).toEqual([]);
  });

  it('resumes a chunked upload at its own piece size and upload id, sending only the missing pieces', async () => {
    const blob = new Blob([new Uint8Array(5 * 1024 * 1024 * 2 + 10)]);   // three 5 MB pieces
    await putCapture(capture('capture-02', { blob, mediaType: 'video', ext: 'mp4' }));
    await saveProgress({ id: 'capture-02', uploadId: 'upload-abcdef12', doneChunks: [0] });   // pre-2026-12: no chunkSize
    const s = server((url) => url.endsWith('/chunk') ? new Response('{}') : ok());
    await drainQueue(deps(s.fetch));
    const chunks = s.calls().filter((c) => c.url === '/api/photos/chunk').map((c) => c.init.body as FormData);
    expect(chunks.map((f) => f.get('index'))).toEqual(['1', '2']);
    expect(new Set(chunks.map((f) => f.get('uploadId')))).toEqual(new Set(['upload-abcdef12']));
    expect(chunks[0].get('total')).toBe('3');
    const done = s.calls().find((c) => c.url === '/api/photos/complete')!;
    expect(JSON.parse(String(done.init.body))).toMatchObject({ uploadId: 'upload-abcdef12', total: 3, captureId: 'capture-02', mediaType: 'video' });
    expect(await getProgress('capture-02')).toBeNull();
  });

  it('leaves a provisional guest for the page, and a refused shot in place while carrying on', async () => {
    await putCapture(capture('capture-03', { sessionToken: 'offline_nonce1', createdAt: 1 }));
    await putCapture(capture('capture-04', { createdAt: 2 }));
    await putCapture(capture('capture-05', { createdAt: 3 }));
    const s = server((_u, init) => (init.body as FormData).get('captureId') === 'capture-04'
      ? new Response(JSON.stringify({ error: 'No shots remaining' }), { status: 403 }) : ok());
    const r = await drainQueue(deps(s.fetch));
    expect(r).toMatchObject({ sent: ['capture-05'], refused: 1, skipped: 1, failed: 0 });
    expect((await listAllCaptures()).map((c) => c.id)).toEqual(['capture-03', 'capture-04']);
  });

  it('stops at the first shot with no signal and throws, so the browser retries the sync later', async () => {
    await putCapture(capture('capture-06', { createdAt: 1 }));
    await putCapture(capture('capture-07', { createdAt: 2 }));
    const s = server(() => { throw new TypeError('Failed to fetch'); });
    const result = { sent: [] as string[], refused: 0, failed: 0, skipped: 0 };
    await expect(drainQueue(deps(s.fetch), result)).rejects.toThrow(/still waiting/);
    expect(s.calls()).toHaveLength(1);
    expect(result.failed).toBe(1);
    expect(await listAllCaptures()).toHaveLength(2);
  });

  it('a 5xx or 429 is not a refusal: the shot stays and the sync is retried', async () => {
    await putCapture(capture('capture-08'));
    const s = server(() => new Response('{"error":"busy"}', { status: 429 }));
    await expect(drainQueue(deps(s.fetch))).rejects.toThrow();
    expect(await listAllCaptures()).toHaveLength(1);
  });
});

describe('the sync handler', () => {
  function worker(windows: { visibilityState?: string; postMessage: ReturnType<typeof vi.fn> }[], f: typeof fetch) {
    let listener: ((e: { tag: string; waitUntil(p: Promise<unknown>): void }) => void) | undefined;
    installUploadSync({ addEventListener: (_t, l) => { listener = l; }, clients: { matchAll: async () => windows } }, f);
    return async (tag = UPLOAD_SYNC_TAG) => {
      let work: Promise<unknown> | undefined;
      listener!({ tag, waitUntil: (p) => { work = p; } });
      return work;
    };
  }
  it('does nothing while a camera tab is visible — that page is uploading', async () => {
    await putCapture(capture('capture-09'));
    const s = server(() => ok());
    await worker([{ visibilityState: 'visible', postMessage: vi.fn() }], s.fetch)();
    expect(s.calls()).toHaveLength(0);
  });
  it('sends while the tab is hidden, and tells it which shots went', async () => {
    await putCapture(capture('capture-10'));
    const tab = { visibilityState: 'hidden', postMessage: vi.fn() };
    const s = server(() => ok());
    await worker([tab], s.fetch)();
    expect(tab.postMessage).toHaveBeenCalledWith({ type: UPLOADED_MESSAGE, ids: ['capture-10'] });
  });
  it('ignores other sync tags', async () => {
    const s = server(() => ok());
    expect(await worker([], s.fetch)('something-else')).toBeUndefined();
  });
});

describe('wiring', () => {
  it('the site worker installs it; the camera registers the tag and settles what the worker sent', () => {
    expect(MAIN_SW).toMatch(/installUploadSync\(sw\)/);
    expect(CAMERA).toMatch(/sync\?\.register\(UPLOAD_SYNC_TAG\)/);
    expect(CAMERA).toMatch(/requestBackgroundSync\(true\);/);
    expect(CAMERA).toMatch(/addEventListener\('message', onWorkerMessage\)/);
    expect(CAMERA).toMatch(/removeEventListener\('message', onWorkerMessage\)/);
  });
});

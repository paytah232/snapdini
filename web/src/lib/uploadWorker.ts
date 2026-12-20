// Background Sync: send what this phone is holding even after the camera page is closed.
//
// WHY. A guest on weak signal at a venue walks out with shots still in the queue (December 2026:
// 11 photos on 3 phones at one event). The camera only uploads while its page is open. On Android,
// Chrome offers Background Sync: the page registers a tag, and when the phone next has a connection
// the browser wakes the service worker with a 'sync' event — page open or not — and retries a
// failed one later with backoff. iOS Safari has no Background Sync; there, reopening the link is
// still the answer (and pending-uploads.ts emails the guest and host to say so).
//
// WHAT IT DOES. The same requests the camera makes (/api/photos, or /api/photos/chunk + /complete),
// from the same IndexedDB queue, with the same idempotency: the server derives the photo id from the
// capture id, so a shot sent by both this worker and a page that reopened at the same moment is
// stored once. After the server's receipt it journals the acknowledgement and deletes the local copy
// (acknowledgeCapture), then tells any open camera tab which shots went, so the tab drops them
// instead of re-sending.
//
// WHAT IT LEAVES. A provisional (offline_) guest — only the page can turn that into a real session.
// A shot the server refused for good (4xx other than 408/429) — the page shows it and offers a copy.
//
// WHEN IT RUNS. The camera registers the tag only as its page is hidden or closed (Camera.svelte
// requestBackgroundSync), so while the page is open the page uploads and this sleeps. There is no
// "is a camera tab open?" check here: clients.matchAll does not list a page this worker does not
// control, which is every first visit, so such a check cannot be relied on (found by the e2e test).
// If a guest returns mid-sync both may send a shot; the server stores it once, by capture id.
import { acknowledgeCapture, getProgress, listAllCaptures, saveProgress, type StoredCapture } from './captureStore';
import { appendCaptureEvidence, failureEvidence, flushCaptureEvidence } from './captureEvidence';
import { chunkForm, chunkHeaders, completeRequest, isFinalRefusal, newUploadId, photoForm, uploadHeaders } from './uploadRequest';
import { chunkSizeFor, LEGACY_CHUNK_SIZE, UPLOAD_SYNC_TAG, UPLOADED_MESSAGE } from './uploadPlan';

export { UPLOAD_SYNC_TAG, UPLOADED_MESSAGE };

/** Chrome stops a sync event after a few minutes. Stop starting new shots well before that, so the
 *  one in flight can finish and the rest are retried on the next event. */
const BUDGET_MS = 150_000;
const REQUEST_TIMEOUT_MS = 60_000;
const CHUNK_RETRIES = 2;

class UploadError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}
const refused = (e: unknown) => e instanceof UploadError && isFinalRefusal(e.status);

export interface UploadDeps {
  fetch: typeof fetch;
  now: () => number;
  connection?: { effectiveType?: string; saveData?: boolean } | null;
}

async function post(deps: UploadDeps, url: string, init: RequestInit): Promise<Response> {
  try {
    return await deps.fetch(url, { method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...init });
  } catch (e) {
    throw new UploadError(e instanceof Error && e.name === 'TimeoutError' ? 'Upload timed out' : 'Network error');
  }
}

async function json(res: Response): Promise<{ photoId?: string; error?: string; missing?: number[] } | null> {
  try { return await res.json(); } catch { return null; }
}

const single = (deps: UploadDeps, c: StoredCapture) =>
  post(deps, '/api/photos', { body: photoForm(c, c.blob), headers: uploadHeaders(c) });

async function chunked(deps: UploadDeps, c: StoredCapture): Promise<Response> {
  const progress = await getProgress(c.id).catch(() => null);
  // A resumed upload keeps the piece size it was cut at: the server reassembles by index.
  const size = progress ? (progress.chunkSize ?? LEGACY_CHUNK_SIZE) : chunkSizeFor(c.blob.size, deps.connection);
  const uploadId = progress?.uploadId ?? newUploadId();
  const total = Math.ceil(c.blob.size / size);
  const done = new Set(progress?.doneChunks ?? []);
  const send = async (index: number) => {
    for (let attempt = 0; ; attempt++) {
      const part = c.blob.slice(index * size, Math.min(c.blob.size, (index + 1) * size));
      try {
        const res = await post(deps, '/api/photos/chunk', { body: chunkForm(c, uploadId, index, total, part), headers: chunkHeaders(c, uploadId, index, total) });
        if (!res.ok) throw new UploadError(`Chunk ${index} failed (${res.status})`, res.status);
        done.add(index);
        await saveProgress({ id: c.id, uploadId, doneChunks: [...done], chunkSize: size }).catch(() => {});
        return;
      } catch (e) {
        if (attempt >= CHUNK_RETRIES) throw e;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  };
  for (let i = 0; i < total; i++) if (!done.has(i)) await send(i);
  const complete = () => post(deps, '/api/photos/complete', completeRequest(c, uploadId, total));
  let res = await complete();
  if (res.status === 409) {   // the server lost some pieces: resend them, then complete again
    for (const i of (await json(res))?.missing ?? []) await send(i);
    res = await complete();
  }
  return res;
}

/** Send one stored capture. Resolves with the photo id once the local copy is safely gone. */
export async function sendStored(deps: UploadDeps, c: StoredCapture): Promise<string | undefined> {
  const meta = { id: c.id, joinCode: c.joinCode, sessionToken: c.sessionToken, blob: c.blob };
  await appendCaptureEvidence(meta, 'upload_started');
  try {
    // Same rule as the camera: anything bigger than one piece, or already begun in pieces, goes in pieces.
    const res = (c.blob.size > chunkSizeFor(c.blob.size, deps.connection) || await getProgress(c.id).catch(() => null))
      ? await chunked(deps, c) : await single(deps, c);
    const body = await json(res);
    if (!res.ok || !body) throw new UploadError(body?.error || `Upload failed (${res.status})`, res.status);
    await acknowledgeCapture(meta, body.photoId);
    return body.photoId;
  } catch (e) {
    await appendCaptureEvidence(meta, 'upload_failed', failureEvidence(e));
    throw e;
  }
}

/** A provisional (offline_) guest's shots wait for the page, which alone can admit them. */
const sendable = (c: StoredCapture) => !!c.sessionToken && !c.sessionToken.startsWith('offline_');

export interface DrainResult { sent: string[]; refused: number; failed: number; skipped: number }

/** Send everything the phone holds, oldest first, until the time budget runs out. Throws when a
 *  shot failed for a reason that may pass (signal, server), so the browser retries the sync later. */
export async function drainQueue(deps: UploadDeps,
  result: DrainResult = { sent: [], refused: 0, failed: 0, skipped: 0 }): Promise<DrainResult> {
  const started = deps.now();
  for (const c of await listAllCaptures()) {
    if (!sendable(c)) { result.skipped++; continue; }
    if (deps.now() - started > BUDGET_MS) { result.failed++; break; }
    try { await sendStored(deps, c); result.sent.push(c.id); }
    catch (e) {
      if (refused(e)) { result.refused++; continue; }
      result.failed++;
      break;   // no signal for one shot means none for the next: stop, and let the browser retry
    }
  }
  await flushCaptureEvidence();
  if (result.failed) throw new UploadError(`${result.failed} capture(s) still waiting`);
  return result;
}

interface SyncEventLike { tag: string; waitUntil(p: Promise<unknown>): void }
interface WindowClientLike { postMessage(m: unknown): void }
interface WorkerScopeLike {
  addEventListener(type: 'sync', listener: (e: SyncEventLike) => void): void;
  clients: { matchAll(o: { type: 'window'; includeUncontrolled: boolean }): Promise<readonly WindowClientLike[]> };
  navigator?: { connection?: UploadDeps['connection'] };
}

/** Wire the 'sync' handler into a service worker. Both workers call this: the site's (SvelteKit)
 *  and the standalone guest camera's (bundled into its sw.js by vite.guest.config.ts). */
// The default wraps fetch rather than passing it: stored on an object and called as deps.fetch(),
// the browser's fetch gets the wrong `this` and throws "Illegal invocation" — every upload failed
// that way until the e2e test ran it in a real worker (Node's fetch does not check, so unit tests
// could not see it).
export function installUploadSync(scope: WorkerScopeLike, fetcher: typeof fetch = (input, init) => fetch(input, init)): void {
  scope.addEventListener('sync', (event) => {
    if (event.tag !== UPLOAD_SYNC_TAG) return;
    event.waitUntil((async () => {
      const windows = await scope.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // Filled as it goes, so a drain that stops on a lost signal still reports what it did send.
      const result: DrainResult = { sent: [], refused: 0, failed: 0, skipped: 0 };
      try {
        await drainQueue({ fetch: fetcher, now: Date.now, connection: scope.navigator?.connection }, result);
      } finally {
        if (result.sent.length) for (const w of windows) w.postMessage({ type: UPLOADED_MESSAGE, ids: result.sent });
      }
    })());
  });
}

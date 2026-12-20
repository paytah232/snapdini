// How the camera's upload queue sends what it holds: the size of each piece, how many captures go up
// at once, and when a failed one may try again. Pure functions, so the rules can be tested without a
// camera, and so the page and the service worker agree on them.
//
// WHY ANY OF THIS CHANGED (December 2026). A 150-guest event: three guests on weak mobile data left
// 11 photos on their phones. Every attempt died 10 to 49 seconds into a 5 MB request (nginx: 400, no
// upstream answer), while 18 other guests at the same party uploaded normally. Photos there averaged
// 6 MB, so each was two 5 MB pieces, and a dropped connection lost half a photo at a time. One
// guest's failing photo also sat at the head of a one-at-a-time queue, so six later shots never even
// started. Smaller pieces, a few uploads in parallel, and a failure that steps aside fix all three.

/** The piece size every upload used before 2026-12. A resumed upload that has no recorded piece size
 *  was started by that code, and its landed pieces are only meaningful at this size. */
export const LEGACY_CHUNK_SIZE = 5 * 1024 * 1024;
export const BASE_CHUNK_SIZE = 1024 * 1024;
export const SLOW_CHUNK_SIZE = 512 * 1024;
/** No upload is cut into more pieces than this; a very large clip gets larger pieces instead. The
 *  server's own piece limit sits just above it (routes/photos.ts MAX_CHUNKS). */
export const MAX_PIECES = 2000;
const STEP = 256 * 1024;

/** The parts of navigator.connection we read. Absent on Safari and Firefox, which is fine. */
export interface ConnectionHint { effectiveType?: string; saveData?: boolean }

export function slowConnection(conn?: ConnectionHint | null): boolean {
  if (!conn) return false;
  return !!conn.saveData || /(^|-)2g$|^3g$/.test(conn.effectiveType ?? '');
}

/** The piece size for a NEW upload of `size` bytes. Once an upload has begun, its size is recorded
 *  and reused: the server reassembles pieces by index, so changing the size mid-upload would put the
 *  wrong bytes at the wrong offsets. */
export function chunkSizeFor(size: number, conn?: ConnectionHint | null): number {
  const base = slowConnection(conn) ? SLOW_CHUNK_SIZE : BASE_CHUNK_SIZE;
  const atLeast = Math.ceil(Math.max(0, size) / MAX_PIECES);
  return Math.max(base, Math.ceil(atLeast / STEP) * STEP);
}

/** How many captures upload at the same time. More than one so a slow or failing shot cannot hold
 *  the rest hostage; never many, because on a weak signal every extra stream slows all of them. */
export function concurrencyFor(conn?: ConnectionHint | null): number {
  const t = conn?.effectiveType ?? '';
  if (conn?.saveData || t === 'slow-2g' || t === '2g') return 1;
  if (t === '3g') return 2;
  return 3;
}

/** How long a capture whose upload failed waits before its next attempt. Others go meanwhile. */
export function retryDelayMs(retries: number): number {
  return Math.min(60_000, Math.ceil(1.5 * Math.max(1, retries)) * 1000);
}

export interface Plannable { status: string; nextAttemptAt?: number }

/** The next capture to send: the first pending one not waiting out a retry delay. */
export function nextUpload<T extends Plannable>(queue: T[], now: number): T | undefined {
  return queue.find((q) => q.status === 'pending' && !(q.nextAttemptAt && q.nextAttemptAt > now));
}

/** When the queue next has something to do because a retry delay ends, or null. */
export function nextWake(queue: Plannable[], now: number): number | null {
  let soonest: number | null = null;
  for (const q of queue) {
    if (q.status !== 'pending' || !q.nextAttemptAt || q.nextAttemptAt <= now) continue;
    if (soonest === null || q.nextAttemptAt < soonest) soonest = q.nextAttemptAt;
  }
  return soonest;
}

/** Background Sync (uploadWorker.ts): the tag the camera registers while shots are waiting, and the
 *  message the worker posts to open camera tabs, { type, ids }, after it has sent some. Here rather
 *  than in uploadWorker.ts so the camera page does not import the worker. */
export const UPLOAD_SYNC_TAG = 'snapdini-uploads';
export const UPLOADED_MESSAGE = 'snapdini-uploaded';

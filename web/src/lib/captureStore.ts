import { appendCaptureEvidence, persistCaptureEvidence, type CaptureMetadata } from './captureEvidence';

// Offline-durable capture queue. Photos/videos are stored in IndexedDB the moment they're
// taken, so they survive a flaky connection, a server outage, OR a page reload/close — they
// upload (or retry) when the connection + server come back. Nothing relies on the network at
// capture time, so "captured moments" aren't lost.

const DB = 'snapdini-captures';
const STORE = 'queue';
// Small side-store for chunked-upload resume state, keyed by capture id. Kept separate from the
// blob so we can update progress after every chunk WITHOUT re-writing the (potentially huge) blob.
const PROGRESS = 'progress';

export interface StoredCapture {
  id: string;
  joinCode: string;
  sessionToken: string;
  blob: Blob;
  mediaType: 'photo' | 'video';
  // Persisted so a queued camera-roll clip is still treated as an upload after a reload —
  // restoring it as a capture would re-impose the strict length rule on exactly the clip that needs
  // the lenient one. Optional for rows written before this field existed.
  source?: 'capture' | 'upload';
  ext: string;
  createdAt: number;
  /* WHAT THE SHUTTER MEASURED, carried across a reload.
   *
   *  These were not persisted at first, and the omission quietly cancelled the feature they belong
   *  to. A reloaded tab rebuilt the queue item without them, so the upload sent no capture time, the
   *  server fell back to its own clock, and a photo taken inside the event was refused for arriving
   *  late — which is precisely and only the case the 24-hour grace exists to serve. A grace that
   *  survives a day cannot be reached by a queue that does not survive a reload.
   *
   *  The rotation fields go the same way for the same reason: a restored clip that lost its turn is
   *  never corrected server-side and never badged, so it stays sideways with nothing to say so.
   *
   *  All optional: rows written before this existed simply have no answer, which is different from
   *  an answer of zero. */
  challengeId?: string;
  capturedAt?: number;
  captureTurn?: number;
  captureRotation?: number;
  captureOrientation?: 'portrait' | 'landscape';
  captureShape?: string;
}

// Resume state for a chunked upload: the server-side upload id and which chunk indices already landed.
export interface UploadProgress {
  id: string;        // capture id
  uploadId: string;  // server reassembly id (stable across reloads)
  doneChunks: number[];
  // The piece size this upload was cut at. Absent on uploads begun before 2026-12, which all used
  // 5 MB pieces (uploadPlan LEGACY_CHUNK_SIZE); a resumed upload must keep its own size, because
  // the server reassembles pieces by index.
  chunkSize?: number;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(PROGRESS)) db.createObjectStore(PROGRESS, { keyPath: 'id' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

const available = () => typeof indexedDB !== 'undefined';

export async function putCapture(c: StoredCapture): Promise<void> {
  if (!available()) throw new Error('This browser cannot save captures on this device');
  const db = await open();
  try {
    await new Promise<void>((res, rej) => {
      const t = db.transaction(STORE, 'readwrite');
      t.objectStore(STORE).put(c);
      t.oncomplete = () => res(); t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Capture storage was interrupted'));
    });
  } finally { db.close(); }
  await appendCaptureEvidence(c, 'local_saved');
}

// A receipt is durable before deleting the blob. If either step fails, an idempotent retry is safe.
export async function acknowledgeCapture(c: CaptureMetadata, photoId?: string): Promise<void> {
  await persistCaptureEvidence(c, 'server_acknowledged', { photoId });
  await deleteCaptureRows(c.id);
}

export async function delCapture(id: string): Promise<void> {
  if (!available()) return;
  const db = await open();
  let capture: StoredCapture | undefined;
  try {
    capture = await new Promise((resolve, reject) => {
      const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(id);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  } finally { db.close(); }
  // Explicit removal remains possible even if ancillary evidence storage is unavailable.
  if (capture) await appendCaptureEvidence(capture, 'local_removed');
  await deleteCaptureRows(id);
}
async function deleteCaptureRows(id: string): Promise<void> {
  if (!available()) return;
  const db = await open();
  try {
    await new Promise<void>((res, rej) => {
      const t = db.transaction([STORE, PROGRESS], 'readwrite');
      t.objectStore(STORE).delete(id);
      t.objectStore(PROGRESS).delete(id);
      t.oncomplete = () => res(); t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Capture storage was interrupted'));
    });
  } finally { db.close(); }
}

// Persist chunked-upload progress so a suspended/reloaded tab RESUMES from the last landed chunk
// instead of restarting the whole upload. Cheap: writes only the id + chunk list, never the blob.
export async function saveProgress(p: UploadProgress): Promise<void> {
  if (!available()) return;
  const db = await open();
  await new Promise<void>((res, rej) => {
    const t = db.transaction(PROGRESS, 'readwrite');
    t.objectStore(PROGRESS).put(p);
    t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('Capture storage was interrupted'));
  });
  db.close();
}

export async function getProgress(id: string): Promise<UploadProgress | null> {
  if (!available()) return null;
  const db = await open();
  const p = await new Promise<UploadProgress | null>((res, rej) => {
    const t = db.transaction(PROGRESS, 'readonly');
    const req = t.objectStore(PROGRESS).get(id);
    req.onsuccess = () => res((req.result as UploadProgress) || null);
    req.onerror = () => rej(req.error);
  });
  db.close();
  return p;
}

export async function listCaptures(joinCode: string): Promise<StoredCapture[]> {
  return (await listAllCaptures()).filter((c) => c.joinCode === joinCode);
}

/** Every event's queued captures, oldest first. The background uploader (uploadWorker.ts) runs with
 *  no page and so no event in mind: whatever this phone is holding, it sends. */
export async function listAllCaptures(): Promise<StoredCapture[]> {
  if (!available()) return [];
  const db = await open();
  const all = await new Promise<StoredCapture[]>((res, rej) => {
    const t = db.transaction(STORE, 'readonly');
    const req = t.objectStore(STORE).getAll();
    req.onsuccess = () => res((req.result as StoredCapture[]) || []);
    req.onerror = () => rej(req.error);
  });
  db.close();
  return all.sort((a, b) => a.createdAt - b.createdAt);
}

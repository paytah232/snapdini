// The upload requests, built in one place for both senders: the camera page (Camera.svelte, over
// XHR for its progress bar) and the Background Sync worker (uploadWorker.ts, over fetch). Two
// copies of these field lists would drift, and a field one of them forgets is silently lost — the
// shutter time, say, which decides whether a late shot is accepted at all.

/** What the server needs to know about a capture, from a live queue item or a stored one. */
export interface UploadSubject {
  id: string;
  sessionToken: string;
  ext: string;
  mediaType: 'photo' | 'video';
  source?: 'capture' | 'upload';
  challengeId?: string;
  captureOrientation?: 'portrait' | 'landscape';
  captureShape?: string;
  captureRotation?: number;
  captureTurn?: number;
  capturedAt?: number;
  durationSecs?: number;
}

/** Headers every upload request carries: who is sending, and which capture (the idempotency key). */
export function uploadHeaders(s: UploadSubject, extra: Record<string, string> = {}): Record<string, string> {
  return { 'X-Session-Token': s.sessionToken, 'X-Capture-Id': s.id, ...extra };
}

/** POST /api/photos — the whole capture in one request. */
export function photoForm(s: UploadSubject, blob: Blob): FormData {
  const form = new FormData();
  form.append('photo', blob, `media.${s.ext}`);
  form.append('sessionToken', s.sessionToken);
  form.append('captureId', s.id);
  form.append('source', s.source ?? 'capture');
  if (s.challengeId) form.append('challengeId', s.challengeId);
  if (s.captureOrientation) form.append('captureOrientation', s.captureOrientation);
  if (s.captureShape) form.append('captureShape', s.captureShape);
  if (s.captureRotation) form.append('captureRotation', String(s.captureRotation));
  // !== undefined, not truthiness: a measured turn of ZERO is a real reading — the phone was
  // square with the page — and is what tells the badge a correctly-framed landscape shot needs no
  // mark. Dropped as falsy, it arrives as NULL ("never measured").
  if (s.captureTurn !== undefined) form.append('captureTurn', String(s.captureTurn));
  if (s.capturedAt) form.append('capturedAt', String(s.capturedAt));
  // `!= null`: a clip under a second reports 0, a real duration. Without it the server must assume
  // the longest clip it accepts when judging a late upload.
  if (s.durationSecs != null) form.append('durationSecs', String(s.durationSecs));
  return form;
}

/** A fresh id for a chunked upload: the server's reassembly folder, so URL-safe and at most 64 chars. */
export const newUploadId = (): string =>
  (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`)
    .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);

/** POST /api/photos/chunk — one piece. */
export function chunkForm(s: UploadSubject, uploadId: string, index: number, total: number, part: Blob): FormData {
  const form = new FormData();
  form.append('chunk', part, 'part');
  form.append('sessionToken', s.sessionToken);
  form.append('captureId', s.id);
  form.append('uploadId', uploadId);
  form.append('index', String(index));
  form.append('total', String(total));
  return form;
}
export const chunkHeaders = (s: UploadSubject, uploadId: string, index: number, total: number) =>
  uploadHeaders(s, { 'X-Upload-Id': uploadId, 'X-Upload-Index': String(index), 'X-Upload-Total': String(total) });

/** POST /api/photos/complete — reassemble the pieces. Its JSON body and headers. */
export function completeRequest(s: UploadSubject, uploadId: string, total: number) {
  return {
    headers: uploadHeaders(s, { 'Content-Type': 'application/json', 'X-Upload-Id': uploadId, 'X-Upload-Total': String(total) }),
    body: JSON.stringify({ sessionToken: s.sessionToken, captureId: s.id, uploadId, total, ext: s.ext, mediaType: s.mediaType,
      source: s.source ?? 'capture', challengeId: s.challengeId, captureOrientation: s.captureOrientation,
      captureShape: s.captureShape, captureRotation: s.captureRotation, captureTurn: s.captureTurn,
      capturedAt: s.capturedAt, durationSecs: s.durationSecs }),
  };
}

/** A refusal that sending again would not change (a full roll, an ended event). 408 and 429 are
 *  "try later", and 5xx is the server's problem, not the shot's. */
export const isFinalRefusal = (status: number) => status >= 400 && status < 500 && status !== 408 && status !== 429;

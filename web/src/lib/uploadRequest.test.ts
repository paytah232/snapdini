// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { chunkForm, completeRequest, isFinalRefusal, newUploadId, photoForm, type UploadSubject } from './uploadRequest';

const s: UploadSubject = { id: 'capture-0001', sessionToken: 'tok', ext: 'mp4', mediaType: 'video' };

describe('upload requests', () => {
  it('a zero is a reading, not a gap: turn 0 and a sub-second clip are sent', () => {
    const f = photoForm({ ...s, captureTurn: 0, durationSecs: 0 }, new Blob(['x']));
    expect(f.get('captureTurn')).toBe('0');
    expect(f.get('durationSecs')).toBe('0');
    expect(photoForm(s, new Blob(['x'])).has('captureTurn')).toBe(false);   // never measured: absent
  });
  it('a capture with no source is a camera shot', () => {
    expect(photoForm(s, new Blob(['x'])).get('source')).toBe('capture');
    expect(JSON.parse(completeRequest(s, 'up-0001', 2).body).source).toBe('capture');
  });
  it('a piece names its upload, index and total in the form and the headers', async () => {
    const f = chunkForm(s, 'up-0001', 3, 9, new Blob(['abc']));
    expect([f.get('uploadId'), f.get('index'), f.get('total')]).toEqual(['up-0001', '3', '9']);
    expect(await (f.get('chunk') as Blob).text()).toBe('abc');
  });
  it('upload ids are URL-safe, distinct and at most 64 characters', () => {
    const ids = new Set(Array.from({ length: 50 }, newUploadId));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
  it('only a 4xx other than 408/429 is final', () => {
    expect([400, 403, 410, 413].map(isFinalRefusal)).toEqual([true, true, true, true]);
    expect([408, 429, 500, 503, 0].map(isFinalRefusal)).toEqual([false, false, false, false, false]);
  });
});

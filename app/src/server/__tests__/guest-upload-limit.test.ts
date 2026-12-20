// Uploads from a real guest are rate-limited per guest, not per venue IP.
//
// The camera now sends ~1 MB pieces (it was 5 MB), so a photo is several requests. A venue on one
// Wi-Fi address shares one IP, and through the 600/min backstop it would start refusing uploads at an
// ordinary rate. These pin the wiring: the guest is proven from the database before the backstop is
// skipped, and an unproven request stays on the backstop exactly as before.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SRC = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');
const PHOTOS = fs.readFileSync(path.join(__dirname, '..', 'routes', 'photos.ts'), 'utf8');

describe('guest upload limit', () => {
  test('only the three upload POSTs, only with a token that names a real participant', () => {
    assert.match(SRC, /GUEST_UPLOAD_PATHS = new Set\(\['\/photos', '\/photos\/chunk', '\/photos\/complete'\]\)/);
    const fn = SRC.slice(SRC.indexOf('async function uploadingGuest'), SRC.indexOf('const identifyUploadingGuest'));
    assert.match(fn, /req\.method !== 'POST'/);
    assert.match(fn, /eq\(participants\.sessionToken, token\)/);
  });

  test('the IP backstop is skipped only for a proven guest, who meets a per-guest limiter instead', () => {
    assert.match(SRC, /\|\| uploadGuests\.has\(req\)/);
    assert.match(SRC, /skip: \(req\) => !uploadGuests\.has\(req\)/);
    assert.match(SRC, /keyGenerator: \(req\) => `guest:\$\{uploadGuests\.get\(req\)\}`/);
    assert.match(SRC, /app\.use\('\/api', identifyUploadingGuest, apiBackstop, guestUploadLimiter\)/);
  });

  test('a failed lookup falls back to the backstop rather than failing the request', () => {
    const mw = SRC.slice(SRC.indexOf('const identifyUploadingGuest'), SRC.indexOf('const guestUploadLimiter'));
    assert.match(mw, /catch \{/);
    assert.match(mw, /next\(\);/);
  });
});

describe('piece limit', () => {
  test('admits 1 MB and 512 KB pieces, capped at the client maximum', () => {
    assert.match(PHOTOS, /const MAX_CHUNKS = Math\.min\(2000, Math\.ceil\(Math\.max\(MAX_VIDEO_MB, MAX_PHOTO_MB\) \* 2\)\) \+ 16;/);
  });
});

// Photos still on guests' phones (pending-uploads.ts): what the two emails say, who may receive
// them, and that each goes out once. The detection query itself was run against a real Postgres
// with synthetic rows when written; the pins here keep its rules from drifting.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cameraUrlFor, guestKey, hostKey, PENDING_MIN_AGE_MS, HOST_NOTICE_AFTER_END_MS } from '../pending-uploads';
import { photosWaitingEmail } from '../guest-emails';
import { photosWaitingHostEmail } from '../inline-emails';

const SRC = readFileSync(join(__dirname, '..', 'pending-uploads.ts'), 'utf8');
const LIFECYCLE = readFileSync(join(__dirname, '..', 'lifecycle.ts'), 'utf8');
const BASE = 'https://snapdini.com';
const NOW = Date.UTC(2026, 11, 20, 2);

const guestView = { guestName: 'Marcus', eventName: 'Gala & Awards', hostName: 'Priya',
  galleryUrl: `${BASE}/e/gala`, timezone: 'Australia/Brisbane', waiting: 3, cameraUrl: `${BASE}/e/gala` };
const hostView = { ownerName: 'Priya', eventName: 'Gala & Awards',
  guests: [{ name: 'Marcus Lee', waiting: 7 }, { name: 'Ana', waiting: 1 }],
  cameraUrl: `${BASE}/e/gala`, emailedGuests: 0, acceptUntil: NOW + 20 * 86_400_000,
  timezone: 'Australia/Brisbane', manageUrl: `${BASE}/admin/ABC123` };

describe('the camera link', () => {
  test('the vanity address when there is one, else the join code — never the gallery', () => {
    assert.equal(cameraUrlFor({ slug: 'gala', joinCode: 'ABC123' }, BASE), `${BASE}/e/gala`);
    assert.equal(cameraUrlFor({ slug: null, joinCode: 'ABC123' }, BASE), `${BASE}/join/ABC123`);
  });
});

describe('the guest email', () => {
  test('plural: the count, the same-phone instruction and the camera link', () => {
    const m = photosWaitingEmail(guestView);
    assert.equal(m.subject, "3 photos from Gala & Awards haven't reached us yet");
    assert.match(m.text, /on that same phone/);
    assert.match(m.text, /https:\/\/snapdini\.com\/e\/gala/);
    assert.match(m.html, /Gala &amp; Awards/);
  });
  test('singular reads as one photo everywhere', () => {
    const m = photosWaitingEmail({ ...guestView, waiting: 1 });
    assert.equal(m.subject, "A photo from Gala & Awards hasn't reached us yet");
    assert.match(m.text, /Your photo from Gala & Awards is still on your phone/);
    assert.match(m.preheader!, /^It is saved/);
    assert.doesNotMatch(m.text, /\bthem\b|They are/);
  });
  test('factual: no offer, no upsell (a designated guest message)', () => {
    const m = photosWaitingEmail(guestView);
    assert.doesNotMatch(m.text, /upgrade|discount|% off|buy|pricing/i);
  });
});

describe('the host email', () => {
  test('counts guests and photos, lists names with counts, and gives the link to send them', () => {
    const m = photosWaitingHostEmail(hostView);
    assert.equal(m.subject, "2 guests took photos at Gala & Awards that haven't reached us yet");
    assert.match(m.text, /We noticed 2 guests took 8 photos/);
    assert.match(m.text, /- Marcus Lee \(7 photos\)/);
    assert.match(m.text, /- Ana \(1 photo\)/);
    assert.match(m.text, /Snapdini will handle the rest/);
    assert.match(m.text, /https:\/\/snapdini\.com\/e\/gala/);
  });
  test('shows names only — the view carries no email address to leak', () => {
    const keys = Object.keys(hostView.guests[0]).sort();
    assert.deepEqual(keys, ['name', 'waiting']);
    assert.match(SRC, /guests: waiting\.map\(\(g\) => \(\{ name: g\.name, waiting: g\.waiting \}\)\)/);
  });
  test('escapes a guest name in HTML', () => {
    const m = photosWaitingHostEmail({ ...hostView, guests: [{ name: '<img src=x>', waiting: 2 }] });
    assert.doesNotMatch(m.html, /<img src=x>/);
  });
  test('mentions guests already emailed only when there were some', () => {
    assert.doesNotMatch(photosWaitingHostEmail(hostView).text, /also emailed/);
    assert.match(photosWaitingHostEmail({ ...hostView, emailedGuests: 1 }).text, /also emailed/);
  });
});

describe('who is told, and once', () => {
  test('timing: a capture must be 2 hours old; the host hears 3 hours after the end', () => {
    assert.equal(PENDING_MIN_AGE_MS, 2 * 3_600_000);
    assert.equal(HOST_NOTICE_AFTER_END_MS, 3 * 3_600_000);
  });
  test('a guest is emailed only with an address AND having asked for their photos', () => {
    assert.match(SRC, /if \(!g\.email \|\| !g\.wantsPhotos\) continue;/);
  });
  test('one-shot keys per guest and per event, claimed before sending, released on failure', () => {
    assert.equal(guestKey('p1'), 'pending-uploads:guest:p1');
    assert.equal(hostKey('e1'), 'pending-uploads:host:e1');
    assert.match(SRC, /onConflictDoNothing\(\)/);
    assert.match(SRC, /if \(outcome === 'failed'\) \{ await unclaim\(key\); continue; \}/);
    assert.match(SRC, /catch \(e\) \{\s*await unclaim\(key\);/);
  });
  test('the host is skipped when an admin or on the analytics exclusion list', () => {
    assert.match(SRC, /owner\.isAdmin \|\| excludeList\(\)\.includes/);
  });
  test('a single piece failing is not a refusal; a whole-upload 4xx (not 408/429) is', () => {
    assert.match(SRC, /stage = 'upload_failed' AND chunk_index IS NULL/);
    assert.match(SRC, /source = 'server' AND stage = 'upload_rejected'/);
    assert.match(SRC, /http_status NOT IN \(408, 429\)/);
    assert.doesNotMatch(SRC, /chunk_rejected/);
  });
  test('a photo row or a deletion tombstone always wins over the journal', () => {
    assert.match(SRC, /canonicalCapturePhotoId\(r\.captureId, \{ eventId, id: r\.participantId \}\)/);
    assert.match(SRC, /captureUploadTombstones/);
  });
  test('the 15-minute lifecycle sweep runs it, after the guest sweep', () => {
    const g = LIFECYCLE.indexOf('await guestSweep(now);');
    const p = LIFECYCLE.indexOf('await pendingUploadsSweep(now);');
    assert.ok(g > 0 && p > g);
  });
});

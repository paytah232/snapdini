// Photos still on guests' phones: what the two emails say, and the link they carry. Who is told,
// when, and only once is behaviour of real SQL, so it is tested against a real Postgres in
// db/pending-uploads.db.test.ts (npm run test:db).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { cameraUrlFor } from '../pending-uploads';
import { photosWaitingEmail } from '../guest-emails';
import { photosWaitingHostEmail } from '../inline-emails';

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
  test('escapes a guest name in HTML', () => {
    const m = photosWaitingHostEmail({ ...hostView, guests: [{ name: '<img src=x>', waiting: 2 }] });
    assert.doesNotMatch(m.html, /<img src=x>/);
  });
  test('mentions guests already emailed only when there were some', () => {
    assert.doesNotMatch(photosWaitingHostEmail(hostView).text, /also emailed/);
    assert.match(photosWaitingHostEmail({ ...hostView, emailedGuests: 1 }).text, /also emailed/);
  });
});

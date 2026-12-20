// Photos still on guests' phones (pending-uploads.ts), against a REAL Postgres.
//
// The detection is SQL over the evidence journal plus the photo and tombstone tables, and the
// one-shot guards are INSERT … ON CONFLICT in app_state: neither means anything against a stub. So
// this runs the real queries on a real, freshly migrated database (the app's own migrations), and
// only the two email senders are recorders.
//
// Run with:  npm run test:db   (DATABASE_URL must name a THROWAWAY database whose name contains
// "test" — this file deletes rows. TESTING.md has the one-line setup.)
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { eq, like } from 'drizzle-orm';

const url = process.env.DATABASE_URL ?? '';
if (!/\/[^/]*test[^/]*$/.test(url)) {
  throw new Error('pending-uploads.db.test: DATABASE_URL must point at a throwaway database whose name contains "test"');
}

import { db, init, pool } from '../../db';
import { appState, captureEvidence, captureUploadTombstones, events, participants, photos, users } from '../../schema';
import { canonicalCapturePhotoId } from '../../capture-photo-id';
import { notifyEvent, pendingForEvent, guestKey, hostKey, type NotifyDeps } from '../../pending-uploads';

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 20, 12);
const EVENT = { id: randomUUID(), name: 'Gala & Awards', joinCode: `T${Date.now().toString(36).toUpperCase()}`.slice(0, 8),
  slug: null as string | null, startsAt: NOW - 8 * H, expiresAt: NOW - 4 * H, purgeAt: NOW + 20 * 24 * H,
  timezone: 'Australia/Brisbane', ownerUserId: '' };
const P = { ana: randomUUID(), ben: randomUUID(), cy: randomUUID(), dee: randomUUID() };

let n = 0;
async function evidence(participantId: string, captureId: string, stage: string, x: { source?: 'client' | 'server'; at?: number; httpStatus?: number; chunkIndex?: number } = {}) {
  const at = x.at ?? NOW - 3 * H;
  await db.insert(captureEvidence).values({ id: randomUUID(), evidenceId: `ev-${n++}`, eventId: EVENT.id, participantId, captureId,
    source: x.source ?? 'client', stage, at, receivedAt: at, httpStatus: x.httpStatus ?? null, chunkIndex: x.chunkIndex ?? null });
}
const saved = (p: string, c: string, at?: number) => evidence(p, c, 'local_saved', { at });

type Sent = { to: string; subject: string; text?: string };
function recorders(over: Partial<NotifyDeps> = {}) {
  const guests: Sent[] = []; const hosts: Sent[] = [];
  const deps: NotifyDeps = {
    ownerOf: async () => ({ ownerName: 'Priya', ownerEmail: 'priya@example.test' }),
    sendGuest: async (m) => { guests.push(m); return 'sent'; },
    sendHost: async (m) => { hosts.push(m); return {}; },
    ...over,
  };
  return { deps, guests, hosts };
}

before(async () => {
  await init();   // the app's own migrations, on the empty database
  const [u] = await db.insert(users).values({ id: randomUUID(), email: `owner-${randomUUID()}@example.test`, createdAt: NOW }).returning({ id: users.id });
  EVENT.ownerUserId = u.id;
  await db.insert(events).values({ ...EVENT, organizerCode: 'ORGTEST1', createdAt: NOW - 30 * 24 * H });
  const guest = (id: string, name: string, email: string | null, wantsPhotos: boolean) =>
    ({ id, eventId: EVENT.id, name, email, wantsPhotos, sessionToken: `tok-${id}`, joinedAt: NOW - 8 * H });
  await db.insert(participants).values([
    guest(P.ana, 'Ana Lima', 'ana@example.test', true),
    guest(P.ben, 'Ben Ode', 'ben@example.test', false),   // left an email but did not ask for photos
    guest(P.cy, 'Cy', null, true),                        // asked, but no address
    guest(P.dee, 'Dee', 'dee@example.test', true),        // everything arrived
  ]);
});
after(async () => {
  await db.delete(events).where(eq(events.id, EVENT.id));   // cascades to participants, evidence, photos
  await db.delete(users).where(eq(users.id, EVENT.ownerUserId));
  await pool.end();
});
beforeEach(async () => {
  await db.delete(captureEvidence).where(eq(captureEvidence.eventId, EVENT.id));
  await db.delete(photos).where(eq(photos.eventId, EVENT.id));
  await db.delete(captureUploadTombstones).where(eq(captureUploadTombstones.eventId, EVENT.id));
  await db.delete(appState).where(like(appState.key, 'pending-uploads:%'));
});

describe('which shots are still on a phone', () => {
  test('saved two hours ago and never stored: counted, per guest, most first', async () => {
    await saved(P.ana, 'cap-a1'); await saved(P.ana, 'cap-a2'); await saved(P.cy, 'cap-c1');
    const w = await pendingForEvent(EVENT.id, NOW);
    assert.deepEqual(w.map((g) => [g.name, g.waiting]), [['Ana Lima', 2], ['Cy', 1]]);
  });

  test('a shot saved under two hours ago is still in flight, not stuck', async () => {
    await saved(P.ana, 'cap-fresh', NOW - H);
    assert.deepEqual(await pendingForEvent(EVENT.id, NOW), []);
  });

  test('stored, replayed, acknowledged or removed: not waiting', async () => {
    for (const [c, stage, source] of [['c1', 'server_stored', 'server'], ['c2', 'server_replayed', 'server'],
      ['c3', 'server_acknowledged', 'client'], ['c4', 'local_removed', 'client']] as const) {
      await saved(P.ana, c); await evidence(P.ana, c, stage, { source });
    }
    assert.deepEqual(await pendingForEvent(EVENT.id, NOW), []);
  });

  test('a photo row or a deletion tombstone wins even when the server journal is missing', async () => {
    await saved(P.dee, 'cap-d1'); await saved(P.dee, 'cap-d2');
    await db.insert(photos).values({ id: canonicalCapturePhotoId('cap-d1', { eventId: EVENT.id, id: P.dee }),
      eventId: EVENT.id, participantId: P.dee, filename: 'x.jpg', takenAt: NOW - 3 * H });
    await db.insert(captureUploadTombstones).values({ photoId: canonicalCapturePhotoId('cap-d2', { eventId: EVENT.id, id: P.dee }),
      eventId: EVENT.id, participantId: P.dee, deletedAt: NOW - 2 * H });
    assert.deepEqual(await pendingForEvent(EVENT.id, NOW), []);
  });

  test('refused for good is not waiting; a busy server or one dropped piece still is', async () => {
    await saved(P.ana, 'full'); await evidence(P.ana, 'full', 'upload_rejected', { source: 'server', httpStatus: 403 });
    await saved(P.ana, 'gaveup'); await evidence(P.ana, 'gaveup', 'upload_failed', { httpStatus: 410 });
    await saved(P.ana, 'busy'); await evidence(P.ana, 'busy', 'upload_rejected', { source: 'server', httpStatus: 429 });
    await saved(P.ana, 'piece'); await evidence(P.ana, 'piece', 'upload_failed', { httpStatus: 400, chunkIndex: 3 });
    const [ana] = await pendingForEvent(EVENT.id, NOW);
    assert.equal(ana.waiting, 2);   // busy + piece
  });
});

describe('who is told, and only once', () => {
  test('the guest email goes only to a guest with an address who asked for photos', async () => {
    await saved(P.ana, 'a'); await saved(P.ben, 'b'); await saved(P.cy, 'c');
    const r = recorders();
    await notifyEvent(EVENT, NOW, r.deps);
    assert.deepEqual(r.guests.map((m) => m.to), ['ana@example.test']);
    assert.match(r.guests[0].subject, /A photo from Gala & Awards hasn't reached us yet/);
    assert.match(r.guests[0].text ?? '', /\/join\/T/);   // the camera link, by join code (no slug)
  });

  test('the host hears once, with names and counts only, and is told who we emailed', async () => {
    await saved(P.ana, 'a1'); await saved(P.ana, 'a2'); await saved(P.ben, 'b');
    const r = recorders();
    await notifyEvent(EVENT, NOW, r.deps);
    assert.equal(r.hosts.length, 1);
    const host = r.hosts[0];
    assert.equal(host.to, 'priya@example.test');
    assert.equal(host.subject, "2 guests took photos at Gala & Awards that haven't reached us yet");
    assert.match(host.text ?? '', /- Ana Lima \(2 photos\)\n- Ben Ode \(1 photo\)/);
    assert.match(host.text ?? '', /emailed the guest who left an email address/);
    assert.ok(!/@example\.test/.test(host.text ?? ''), 'no guest address in the host email');
  });

  test('a second sweep sends nothing new', async () => {
    await saved(P.ana, 'a');
    const first = recorders(); await notifyEvent(EVENT, NOW, first.deps);
    const again = recorders(); await notifyEvent(EVENT, NOW + 15 * 60_000, again.deps);
    assert.equal(first.guests.length + first.hosts.length, 2);
    assert.equal(again.guests.length + again.hosts.length, 0);
    const keys = (await db.select().from(appState).where(like(appState.key, 'pending-uploads:%'))).map((r) => [r.key, r.value]).sort();
    assert.deepEqual(keys, [[guestKey(P.ana), 'sent'], [hostKey(EVENT.id), 'sent']].sort());
  });

  test('a failed send is released, so the next sweep tries again', async () => {
    await saved(P.ana, 'a');
    const failing = recorders({ sendGuest: async () => 'failed', sendHost: async () => { throw new Error('smtp down'); } });
    await notifyEvent(EVENT, NOW, failing.deps);
    assert.equal((await db.select().from(appState).where(like(appState.key, 'pending-uploads:%'))).length, 0);
    const retry = recorders(); await notifyEvent(EVENT, NOW + 15 * 60_000, retry.deps);
    assert.equal(retry.guests.length, 1); assert.equal(retry.hosts.length, 1);
  });

  test('the host is not told until three hours after the end, nor at all when not a real customer', async () => {
    await saved(P.ana, 'a');
    const early = recorders();
    await notifyEvent({ ...EVENT, expiresAt: NOW - 2 * H }, NOW, early.deps);
    assert.equal(early.hosts.length, 0);
    const internal = recorders({ ownerOf: async () => null });
    await notifyEvent(EVENT, NOW, internal.deps);
    assert.equal(internal.hosts.length, 0);
  });

  test('two sweeps racing send one email, not two', async () => {
    await saved(P.ana, 'a');
    const a = recorders(); const b = recorders();
    await Promise.all([notifyEvent(EVENT, NOW, a.deps), notifyEvent(EVENT, NOW, b.deps)]);
    assert.equal(a.guests.length + b.guests.length, 1);
    assert.equal(a.hosts.length + b.hosts.length, 1);
  });
});

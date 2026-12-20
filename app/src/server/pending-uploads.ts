// Photos still on guests' phones: find them, and tell the people who can get them sent.
//
// WHY. The camera saves each shot on the phone first and uploads it after. A guest on weak signal, or
// who closes the page too early, can leave shots there; reopening the event link on the same phone
// sends them (the server accepts a shot taken during the event until the event's media is purged).
// December 2026: three guests at a 150-guest event left 11 photos on their phones, and neither they
// nor the host had any way to know.
//
// HOW WE KNOW. The phone journals every capture it saves ('local_saved') to capture_evidence, and
// the server journals what it stores. A capture the phone reported saving, that the server never
// stored, that has no photo row or deletion tombstone, and that the guest did not remove, is still on
// the phone. That journal only reaches us when the phone had SOME connection, so this can undercount;
// it never overcounts a photo we hold.
//
// WHO IS TOLD, ONCE EACH (owner decision 2026-12-19):
//   · the guest, if they left an email AND asked for their photos (participants.wantsPhotos, the
//     consent gate for every guest email, guest-delivery.ts) — once that capture is 2 hours old;
//   · the host, 3 hours after the event ends: guest NAMES only and the event link to send them.
// The one-shot guards live in app_state (key → outcome), so this needs no migration.
import { and, eq, gte, inArray, isNotNull, isNull, lte, ne } from 'drizzle-orm';
import { all, db } from './db';
import { appState, captureUploadTombstones, events, participants, photos } from './schema';
import * as email from './email';
import { canonicalCapturePhotoId } from './capture-photo-id';
import { DEMO_NAME } from './lib';
import { photosWaitingEmail, type GuestMessage } from './guest-emails';
import { photosWaitingHostEmail } from './inline-emails';
import { BASE, firstName, sendToGuest } from './guest-delivery';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A capture this old that the server still lacks is stuck, not merely in flight. */
export const PENDING_MIN_AGE_MS = 2 * HOUR;
/** The host hears after the event, once phones have had a chance to finish on the way home. */
export const HOST_NOTICE_AFTER_END_MS = 3 * HOUR;
/** Events that ended longer ago than this are not swept. capture_evidence is kept 30 days. */
const LOOKBACK_MS = 21 * DAY;

export const guestKey = (participantId: string) => `pending-uploads:guest:${participantId}`;
export const hostKey = (eventId: string) => `pending-uploads:host:${eventId}`;

/** The camera link a guest reopens. The camera, not the gallery: only the camera sends what a phone
 *  holds, and it finds the queue by the event's join code whichever address opened it. */
export const cameraUrlFor = (ev: { slug: string | null; joinCode: string }, base = BASE()) =>
  ev.slug ? `${base}/e/${ev.slug}` : `${base}/join/${ev.joinCode}`;

export interface WaitingGuest {
  participantId: string; name: string; email: string | null; wantsPhotos: boolean; waiting: number;
}

/** Which guests of one event have shots on their phone that we do not hold, and how many each. */
export async function pendingForEvent(eventId: string, now = Date.now()): Promise<WaitingGuest[]> {
  // Saved on the phone, at least PENDING_MIN_AGE_MS ago by OUR clock (received_at, not the phone's),
  // and not settled. Settled: stored or replayed by the server, acknowledged or removed by the
  // phone, or the WHOLE upload refused for good (a 4xx other than 408/429 on /photos or /complete,
  // or the phone's final failure row — a full roll, an ended event), which reopening the link would
  // not change. One piece's failed attempt is not a refusal: at a weak-signal venue a truncated
  // piece can come back 400 and the phone simply resends it.
  const rows = await all<{ participantId: string; captureId: string }>(
    `WITH saved AS (
       SELECT participant_id, capture_id, min(received_at) AS saved_at
         FROM capture_evidence
        WHERE event_id = ? AND source = 'client' AND stage = 'local_saved'
        GROUP BY 1, 2),
     settled AS (
       SELECT DISTINCT participant_id, capture_id
         FROM capture_evidence
        WHERE event_id = ?
          AND (stage IN ('server_stored', 'server_replayed')
               OR (source = 'client' AND stage IN ('server_acknowledged', 'local_removed'))
               OR (((source = 'client' AND stage = 'upload_failed' AND chunk_index IS NULL)
                    OR (source = 'server' AND stage = 'upload_rejected'))
                   AND http_status BETWEEN 400 AND 499 AND http_status NOT IN (408, 429))))
     SELECT s.participant_id AS "participantId", s.capture_id AS "captureId"
       FROM saved s
      WHERE s.saved_at <= ?
        AND NOT EXISTS (SELECT 1 FROM settled d
                         WHERE d.participant_id = s.participant_id AND d.capture_id = s.capture_id)`,
    [eventId, eventId, now - PENDING_MIN_AGE_MS]);
  if (!rows.length) return [];

  // The photo table is the authority, whatever the journal says: the server's journal write is
  // best-effort and can be missing for a photo we hold. Same derivation the upload route uses.
  const byPhotoId = new Map(rows.map((r) => [canonicalCapturePhotoId(r.captureId, { eventId, id: r.participantId }), r]));
  const ids = [...byPhotoId.keys()];
  const held = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    for (const p of await db.select({ id: photos.id }).from(photos).where(and(eq(photos.eventId, eventId), inArray(photos.id, part)))) held.add(p.id);
    for (const t of await db.select({ id: captureUploadTombstones.photoId }).from(captureUploadTombstones)
      .where(and(eq(captureUploadTombstones.eventId, eventId), inArray(captureUploadTombstones.photoId, part)))) held.add(t.id);
  }
  const counts = new Map<string, number>();
  for (const [photoId, r] of byPhotoId) if (!held.has(photoId)) counts.set(r.participantId, (counts.get(r.participantId) ?? 0) + 1);
  if (!counts.size) return [];

  const people = await db.select({ id: participants.id, name: participants.name, email: participants.email, wantsPhotos: participants.wantsPhotos })
    .from(participants).where(and(eq(participants.eventId, eventId), inArray(participants.id, [...counts.keys()])));
  return people
    .map((p) => ({ participantId: p.id, name: p.name, email: p.email, wantsPhotos: p.wantsPhotos, waiting: counts.get(p.id) ?? 0 }))
    .filter((g) => g.waiting > 0)
    .sort((a, b) => b.waiting - a.waiting || a.name.localeCompare(b.name));
}

/** Claim a one-shot guard. True if this caller is the one that may send. */
async function claim(key: string, now: number): Promise<boolean> {
  const r = await db.insert(appState).values({ key, value: 'claimed', updatedAt: now })
    .onConflictDoNothing().returning({ key: appState.key });
  return r.length > 0;
}
async function settle(key: string, value: 'sent' | 'suppressed' | 'none', now: number) {
  await db.update(appState).set({ value, updatedAt: now }).where(eq(appState.key, key));
}
async function unclaim(key: string) {
  await db.delete(appState).where(eq(appState.key, key));
}

type SweepEvent = Pick<typeof events.$inferSelect,
  'id' | 'name' | 'joinCode' | 'slug' | 'expiresAt' | 'purgeAt' | 'timezone' | 'ownerUserId'>;

/** What notifyEvent needs from the rest of the server. `ownerOf` is lifecycle.ts eventWithOwner —
 *  the one definition of "a real customer we may email" (not an admin, not on the exclusion list) —
 *  passed in rather than imported, because lifecycle.ts imports this file. The senders default to
 *  the real ones; tests pass recorders. */
export interface NotifyDeps {
  ownerOf: (eventId: string) => Promise<{ ownerName: string; ownerEmail: string } | null>;
  sendGuest?: (m: GuestMessage & { to: string }, eventId: string) => Promise<'sent' | 'suppressed' | 'failed'>;
  sendHost?: (m: GuestMessage & { to: string }) => Promise<{ suppressed?: boolean }>;
}
const realSendGuest: NonNullable<NotifyDeps['sendGuest']> = (m, eventId) => sendToGuest(m, eventId, 'photos-waiting');
const realSendHost: NonNullable<NotifyDeps['sendHost']> = (m) =>
  email.sendMail({ ...m, replyTo: 'support@snapdini.com', tag: 'photos-waiting' });

/** One event: tell its waiting guests, and its host when the time comes. */
export async function notifyEvent(ev: SweepEvent, now: number, deps: NotifyDeps) {
  const { sendGuest = realSendGuest, sendHost = realSendHost } = deps;
  const result = { guests: 0, guestEmails: 0, host: false };
  const waiting = await pendingForEvent(ev.id, now);
  if (!waiting.length) return result;
  result.guests = waiting.length;
  const owner = await deps.ownerOf(ev.id);
  const cameraUrl = cameraUrlFor(ev);

  // ── Guests: only with an address AND having asked for their photos ──
  for (const g of waiting) {
    if (!g.email || !g.wantsPhotos) continue;
    const key = guestKey(g.participantId);
    if (!(await claim(key, now))) continue;
    const m = photosWaitingEmail({ guestName: firstName(g.name), eventName: ev.name, hostName: owner?.ownerName ?? '',
      galleryUrl: cameraUrl, timezone: ev.timezone, waiting: g.waiting, cameraUrl });
    const outcome = await sendGuest({ ...m, to: g.email }, ev.id);
    if (outcome === 'failed') { await unclaim(key); continue; }
    await settle(key, outcome, now);
    if (outcome === 'sent') result.guestEmails++;
  }

  // ── Host: once, a while after the end, and only a real customer ──
  if (ev.expiresAt > now - HOST_NOTICE_AFTER_END_MS || !owner) return result;
  const key = hostKey(ev.id);
  if (!(await claim(key, now))) return result;
  // Guests we have told, ever (this sweep or an earlier one), so the host is not asked to chase
  // someone without being told we already wrote to them.
  const told = await db.select({ key: appState.key }).from(appState)
    .where(and(inArray(appState.key, waiting.map((g) => guestKey(g.participantId))), eq(appState.value, 'sent')));
  const m = photosWaitingHostEmail({
    ownerName: owner.ownerName, eventName: ev.name,
    guests: waiting.map((g) => ({ name: g.name, waiting: g.waiting })),
    cameraUrl, emailedGuests: told.length, acceptUntil: ev.purgeAt ?? null, timezone: ev.timezone,
    manageUrl: `${BASE()}/admin/${ev.joinCode}`,
  });
  try {
    const r = await sendHost({ ...m, to: owner.ownerEmail });
    await settle(key, r.suppressed ? 'suppressed' : 'sent', now);
    result.host = !r.suppressed;
  } catch (e) {
    await unclaim(key);
    console.error(`[pending-uploads] host notice ${ev.id} failed: ${(e as Error).message}`);
  }
  return result;
}

/** The events worth looking at: started, not purged, ended within the lookback, a real owner. */
export async function candidateEvents(now = Date.now()): Promise<SweepEvent[]> {
  return db.select({ id: events.id, name: events.name, joinCode: events.joinCode, slug: events.slug,
    expiresAt: events.expiresAt, purgeAt: events.purgeAt, timezone: events.timezone, ownerUserId: events.ownerUserId })
    .from(events).where(and(
      isNotNull(events.ownerUserId), isNull(events.purgedAt), ne(events.name, DEMO_NAME),
      lte(events.startsAt, now), gte(events.expiresAt, now - LOOKBACK_MS),
    ));
}

/** Called from the 15-minute lifecycle sweep. One event's failure never stops the rest. */
export async function pendingUploadsSweep(now: number, deps: NotifyDeps): Promise<void> {
  if (!email.enabled) return;
  let evs: SweepEvent[];
  try { evs = await candidateEvents(now); }
  catch (e) { console.error('[pending-uploads] candidate read failed:', (e as Error).message); return; }
  for (const ev of evs) {
    try {
      const r = await notifyEvent(ev, now, deps);
      if (r.guestEmails || r.host) console.log(`[pending-uploads] ${ev.joinCode}: ${r.guests} guest(s) waiting, ${r.guestEmails} guest email(s), host ${r.host ? 'told' : 'not yet'}`);
    } catch (e) {
      console.error(`[pending-uploads] ${ev.id} failed: ${(e as Error).message}`);
    }
  }
}

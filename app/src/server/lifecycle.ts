import { and, eq, isNull, isNotNull, lte, gte, ne, or, sql } from 'drizzle-orm';
import { randomBytes } from 'crypto';
import { db } from './db';
import { events, photos, users } from './schema';
import * as email from './email';
import { welcomeEmail, checkinEmail, surveyEmail, accountWelcomeEmail, activationNudgeEmail, paymentReminderEmail, type LifecycleView } from './lifecycle-emails';
import { amountDueCents, CURRENCY } from './billing';
import { ensureHostReward } from './host-reward';
import { optionalSendDecision, prefsUrlFor } from './email-prefs';
import { guestSweep } from './guest-delivery';
import { pendingUploadsSweep } from './pending-uploads';
import { skipWriteSweep } from './readonly';

// Customer lifecycle emails, run in-process on a timer (same shape as the retention sweep). Welcome
// fires immediately from the Stripe webhook; check-in and survey are found by the sweep. Every send
// is gated by an ATOMIC CLAIM — `UPDATE … WHERE <col> IS NULL RETURNING id` — so even with multiple
// app replicas a given email can only ever be claimed once (and is un-claimed if the send throws, so
// it retries next tick). No global lock needed. Controlled by LIFECYCLE_EMAILS=1 (off by default).

const SWEEP_MS = 15 * 60 * 1000;               // 15-minute tick
const DAY = 86_400_000;
const CHECKIN_WINDOW_MS = 6 * DAY;             // start sending check-ins from ~6 days out
const CHECKIN_CUTOFF_MS = 12 * 60 * 60 * 1000; // …but not inside the last 12h before the event
const CHECKIN_MIN_LEAD_MS = 3 * DAY;           // only if booked ≥3 days before the event (else the welcome covered it)
const MIN_SINCE_CREATE_MS = 36 * 60 * 60 * 1000; // never email within 36h of the booking (no barrage)
const SURVEY_DELAY_MS = 3 * DAY;               // survey goes 3 days after the event ends
const SLIDESHOW_MIN_PHOTOS = 8;                // below this there is no slideshow worth making

const enabled = () => process.env.LIFECYCLE_EMAILS === '1';
// Its own switch on top of LIFECYCLE_EMAILS: turning it on sends to every upcoming unpaid event at
// once, so it is switched on deliberately, after the list has been looked at (scripts/payment-reminders.ts).
const paymentRemindersEnabled = () => process.env.PAYMENT_REMINDER_EMAILS === '1';

const PAY_FIRST_AFTER_MS = DAY;                 // first reminder a day after booking…
const PAY_FINAL_WINDOW_MS = 3 * DAY;            // …the final one inside the last 3 days before the start
const PAY_MIN_SINCE_CREATE_MS = 2 * 60 * 60 * 1000; // never while they may still be at the checkout
const PAY_MIN_GAP_MS = 20 * 60 * 60 * 1000;     // and never two reminders within the same day

type PayRow = { ownerUserId: string | null; paid: boolean; refundedAt: number | null; purgedAt: number | null;
  createdAt: number; startsAt: number; expiresAt: number;
  paymentReminderSentAt: number | null; paymentFinalReminderSentAt: number | null };

/** Which payment reminder an event is due, if any. Pure, so the timing rules are testable.
 *  `dueCents` is amountDueCents(ev): 0 for paid, free-tier, refunded or billing-off events. */
export function paymentReminderDue(ev: PayRow, dueCents: number, now = Date.now()): 'first' | 'final' | null {
  if (!ev.ownerUserId || ev.paid || ev.refundedAt || ev.purgedAt || dueCents <= 0) return null;
  if (ev.expiresAt <= now) return null;                         // over: nothing left to pay for
  if (now - ev.createdAt < PAY_MIN_SINCE_CREATE_MS) return null;
  if (ev.paymentFinalReminderSentAt) return null;
  const inFinalWindow = ev.startsAt - now <= PAY_FINAL_WINDOW_MS;
  if (inFinalWindow) {
    if (ev.paymentReminderSentAt && now - ev.paymentReminderSentAt < PAY_MIN_GAP_MS) return null;
    return 'final';
  }
  if (!ev.paymentReminderSentAt && now - ev.createdAt >= PAY_FIRST_AFTER_MS) return 'first';
  return null;
}

const moneyLabel = (cents: number) =>
  new Intl.NumberFormat('en-AU', { style: 'currency', currency: CURRENCY.toUpperCase() }).format(cents / 100)
    .replace(/^\$/, CURRENCY === 'aud' ? 'A$' : '$');

/** The reminder for one event, built from the live row. Exported for the review/test script, so
 *  the test email is the same message a host would get, not a mock-up of it. */
export async function buildPaymentReminder(eventId: string, final: boolean) {
  const [row] = await db.select({ ev: events, email: users.email, name: users.displayName })
    .from(events).innerJoin(users, eq(users.id, events.ownerUserId)).where(eq(events.id, eventId));
  if (!row) return null;
  const due = amountDueCents(row.ev);
  const mail = paymentReminderEmail({
    ownerName: firstName(row.name, row.email),
    eventName: row.ev.name,
    datesLabel: datesLabel(row.ev.startsAt, row.ev.expiresAt, row.ev.timezone),
    guestCap: row.ev.guestCap,
    amountLabel: moneyLabel(due),
    payUrl: `${BASE()}/admin/${row.ev.joinCode}?pay=1`,
    final,
  });
  return { ...mail, to: row.email, dueCents: due };
}
const BASE = () => (process.env.BASE_URL || 'https://snapdini.com').replace(/\/$/, '');
const excludeList = () => (process.env.ANALYTICS_EXCLUDE_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

// First name for greetings. Deliberately does NOT fall back to the email prefix — a missing name
// yields '' so emails say "Hi there" rather than leaking something like "Hi gillian.kieran40".
const firstName = (name?: string | null, _emailAddr?: string | null) =>
  (name || '').trim().split(/\s+/)[0] || '';

const newToken = () => randomBytes(24).toString('base64url');

// Format the event window in the event's own timezone: "Sat 24 Oct 2026" or "Sat 24 – Mon 26 Oct 2026".
function datesLabel(startMs: number, endMs: number, tz?: string | null): string {
  const z = tz || 'Australia/Brisbane';
  const f = (ms: number, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-AU', { timeZone: z, ...opts }).format(new Date(ms));
  const wd = (ms: number) => f(ms, { weekday: 'short' });
  const day = (ms: number) => f(ms, { day: 'numeric' });
  const my = (ms: number) => f(ms, { month: 'short', year: 'numeric' });
  const sameDay = f(startMs, { year: 'numeric', month: 'short', day: 'numeric' }) === f(endMs, { year: 'numeric', month: 'short', day: 'numeric' });
  return sameDay ? `${wd(startMs)} ${day(startMs)} ${my(startMs)}`
                 : `${wd(startMs)} ${day(startMs)} – ${wd(endMs)} ${day(endMs)} ${my(endMs)}`;
}

type EventRow = typeof events.$inferSelect;

function buildView(ev: EventRow, ownerName: string, extra?: { surveyUrl?: string; startsSoon?: boolean; unsubUrl?: string }): LifecycleView {
  let framesAll = false;
  try { framesAll = (JSON.parse(ev.aspectRatios || '["1:1"]') as string[]).some((a) => a && a !== '1:1'); } catch { /* */ }
  return {
    ownerName,
    eventName: ev.name,
    guestCap: ev.guestCap,
    shotsPerGuest: ev.maxPhotos,
    framesAll,
    hasVideo: ev.videoSeconds > 0,
    videoSeconds: ev.videoSeconds,
    revealMode: ev.revealMode as LifecycleView['revealMode'],
    retentionDays: ev.retentionDays,
    datesLabel: datesLabel(ev.startsAt, ev.expiresAt, ev.timezone),
    manageUrl: `${BASE()}/dashboard`,
    // No unsubscribe link by default, and deliberately not a mailto placeholder.
    //
    // It used to be `mailto:support@…?subject=Unsubscribe <code>`, which looked like compliance and
    // was not: nothing in this codebase reads inbound mail, so the recipient's one attempt to stop
    // hearing from us went nowhere and told them it had worked. The emails that ARE optional
    // override this with prefsUrlFor() — a real preference centre reachable without signing in. The
    // event emails are service messages about something the host set up themselves, and carry no
    // link at all rather than a broken one. See email-prefs.ts for where that line is drawn.
    ...extra,
  };
}

// Load the event + its owner, returning null unless the owner is a real, non-internal customer.
async function eventWithOwner(eventId: string): Promise<{ ev: EventRow; ownerName: string; ownerEmail: string } | null> {
  const [row] = await db.select({ ev: events, email: users.email, name: users.displayName, isAdmin: users.isAdmin })
    .from(events).innerJoin(users, eq(users.id, events.ownerUserId)).where(eq(events.id, eventId));
  if (!row || !row.email) return null;
  if (row.isAdmin || excludeList().includes(row.email.toLowerCase())) return null;
  return { ev: row.ev, ownerName: firstName(row.name, row.email), ownerEmail: row.email };
}

// ── Welcome (called from the Stripe webhook on first payment) ─────────────────
export async function sendWelcome(eventId: string): Promise<void> {
  if (!enabled() || !email.enabled) return;
  const info = await eventWithOwner(eventId);
  if (!info) return;
  // Atomic claim: only the first caller to flip welcome_sent_at from NULL proceeds.
  const claimed = await db.update(events).set({ welcomeSentAt: Date.now() })
    .where(and(eq(events.id, eventId), isNull(events.welcomeSentAt))).returning({ id: events.id });
  if (!claimed.length) return;
  const startsSoon = info.ev.startsAt - Date.now() < CHECKIN_MIN_LEAD_MS;
  const mail = welcomeEmail(buildView(info.ev, info.ownerName, { startsSoon }));
  try {
    await email.sendMail({ to: info.ownerEmail, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com' });
  } catch (e) {
    await db.update(events).set({ welcomeSentAt: null }).where(eq(events.id, eventId)); // un-claim → retry not applicable, but don't lie
    console.error(`[lifecycle] welcome ${eventId} failed: ${(e as Error).message}`);
  }
}

// Whether the post-event email should mention the slideshow, and with what. Pulled out of the sweep
// so the rules are testable: they are product decisions, not plumbing, and getting one wrong sends a
// host to a feature that cannot work for them.
export function slideshowOffer(
  ev: { purgedAt: number | null; purgeAt: number | null; joinCode: string },
  photoCount: number,
  base: string,
  now = Date.now(),
): { url: string; photoCount: number; photosUntil: number } | undefined {
  if (ev.purgedAt) return undefined;                      // the photos are already gone
  if (!ev.purgeAt || ev.purgeAt <= now) return undefined;  // …or go before they could act
  // A floor, not just "> 0": a slideshow of three photos is not a slideshow, and suggesting one for
  // an event that barely happened is worse than saying nothing.
  if (photoCount < SLIDESHOW_MIN_PHOTOS) return undefined;
  // No organizer code in the link — the other lifecycle emails don't put one in a URL either, and
  // the host's session resolves it. An emailed code is a bearer credential.
  return { url: `${base}/admin/${ev.joinCode}/review?view=slideshow`, photoCount, photosUntil: ev.purgeAt };
}

// ── The sweep: account welcome + activation nudge + check-in + survey ─────────
async function sweep(): Promise<void> {
  if (!enabled() || !email.enabled) return;
  const now = Date.now();
  const excl = excludeList();

  // ACCOUNT WELCOME — recently-verified accounts (covers email/magic/Google signups uniformly).
  const welcomeCandidates = await db.select({ id: users.id, email: users.email, name: users.displayName }).from(users).where(and(
    isNull(users.accountWelcomeSentAt),
    eq(users.isAdmin, false),
    isNotNull(users.emailVerifiedAt),
    gte(users.createdAt, now - 2 * DAY),   // recent only; backfill marks pre-existing accounts
  ));
  for (const u of welcomeCandidates) {
    if (!u.email || excl.includes(u.email.toLowerCase())) { await db.update(users).set({ accountWelcomeSentAt: now }).where(eq(users.id, u.id)); continue; }
    const claimed = await db.update(users).set({ accountWelcomeSentAt: now })
      .where(and(eq(users.id, u.id), isNull(users.accountWelcomeSentAt))).returning({ id: users.id });
    if (!claimed.length) continue;
    // Not gated on a preference: this is the first thing an account ever receives, so there is
    // nothing anyone could have opted out of yet. It carries the link because it is the one message
    // everyone reads — the earliest chance to say no to the optional ones that follow.
    const mail = accountWelcomeEmail({ ownerName: firstName(u.name, u.email), createUrl: `${BASE()}/app`,
      unsubUrl: await prefsUrlFor(u.id, BASE()) });
    try { await email.sendMail({ to: u.email, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com' }); }
    catch (e) { await db.update(users).set({ accountWelcomeSentAt: null }).where(eq(users.id, u.id)); console.error(`[lifecycle] account welcome ${u.id} failed: ${(e as Error).message}`); }
  }

  // ACTIVATION NUDGE — verified accounts that signed up 7–30 days ago, still have no event.
  const nudgeCandidates = await db.select({ id: users.id, email: users.email, name: users.displayName }).from(users).where(and(
    isNull(users.activationNudgeSentAt),
    eq(users.isAdmin, false),
    isNotNull(users.emailVerifiedAt),
    lte(users.createdAt, now - 7 * DAY),
    gte(users.createdAt, now - 30 * DAY),
    sql`NOT EXISTS (SELECT 1 FROM events WHERE events.owner_user_id = ${users.id})`,
  ));
  for (const u of nudgeCandidates) {
    if (!u.email || excl.includes(u.email.toLowerCase())) { await db.update(users).set({ activationNudgeSentAt: now }).where(eq(users.id, u.id)); continue; }
    // Checked BEFORE the claim, and a failed read is not consent. 'opted-out' still burns the guard
    // column: they said no once, and leaving it NULL would have the sweep reconsider them forever.
    const decision = await optionalSendDecision(u.id, 'activationNudgeEmail');
    if (decision === 'unknown') continue;                       // retry next tick rather than guess
    if (decision === 'opted-out') { await db.update(users).set({ activationNudgeSentAt: now }).where(eq(users.id, u.id)); continue; }
    const claimed = await db.update(users).set({ activationNudgeSentAt: now })
      .where(and(eq(users.id, u.id), isNull(users.activationNudgeSentAt))).returning({ id: users.id });
    if (!claimed.length) continue;
    const mail = activationNudgeEmail({ ownerName: firstName(u.name, u.email), createUrl: `${BASE()}/app`,
      unsubUrl: await prefsUrlFor(u.id, BASE()) });
    try { await email.sendMail({ to: u.email, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com' }); }
    catch (e) { await db.update(users).set({ activationNudgeSentAt: null }).where(eq(users.id, u.id)); console.error(`[lifecycle] nudge ${u.id} failed: ${(e as Error).message}`); }
  }

  // CHECK-IN — real-owner events, in the [start-6d, start-12h] window, booked with ≥3d lead and
  // created ≥36h ago, not already sent.
  const checkinCandidates = await db.select().from(events).where(and(
    isNotNull(events.ownerUserId),
    isNull(events.checkinSentAt),
    gte(events.startsAt, now + CHECKIN_CUTOFF_MS),
    lte(events.startsAt, now + CHECKIN_WINDOW_MS),
    lte(events.createdAt, now - MIN_SINCE_CREATE_MS),
    sql`${events.startsAt} - ${events.createdAt} >= ${CHECKIN_MIN_LEAD_MS}`,
  ));
  for (const ev of checkinCandidates) {
    // An unpaid event refuses every guest, so "nearly there, you're all set" would be untrue. Not
    // claimed, so the check-in still goes if they pay in time; the payment reminder covers it meanwhile.
    if (amountDueCents(ev) > 0) continue;
    const info = await eventWithOwner(ev.id);
    if (!info) { await db.update(events).set({ checkinSentAt: now }).where(eq(events.id, ev.id)); continue; } // internal/demo → mark to skip forever
    const claimed = await db.update(events).set({ checkinSentAt: now })
      .where(and(eq(events.id, ev.id), isNull(events.checkinSentAt))).returning({ id: events.id });
    if (!claimed.length) continue;
    const mail = checkinEmail(buildView(info.ev, info.ownerName));
    try { await email.sendMail({ to: info.ownerEmail, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com' }); }
    catch (e) { await db.update(events).set({ checkinSentAt: null }).where(eq(events.id, ev.id)); console.error(`[lifecycle] checkin ${ev.id} failed: ${(e as Error).message}`); }
  }

  // PAYMENT REMINDERS — events booked on a paid plan whose checkout never completed. Guests are
  // refused until it is paid, and before this nothing told the host. Same atomic-claim shape.
  if (paymentRemindersEnabled()) {
    const payCandidates = await db.select().from(events).where(and(
      isNotNull(events.ownerUserId),
      eq(events.paid, false),
      isNull(events.refundedAt),
      isNull(events.purgedAt),
      isNull(events.paymentFinalReminderSentAt),
      gte(events.expiresAt, now),
    ));
    for (const ev of payCandidates) {
      const kind = paymentReminderDue(ev, amountDueCents(ev), now);
      if (!kind) continue;
      const info = await eventWithOwner(ev.id);
      if (!info) {   // internal/admin/excluded owner → never chase
        await db.update(events).set({ paymentReminderSentAt: now, paymentFinalReminderSentAt: now }).where(eq(events.id, ev.id));
        continue;
      }
      const col = kind === 'final' ? events.paymentFinalReminderSentAt : events.paymentReminderSentAt;
      const claimed = await db.update(events)
        .set(kind === 'final' ? { paymentFinalReminderSentAt: now } : { paymentReminderSentAt: now })
        .where(and(eq(events.id, ev.id), isNull(col))).returning({ id: events.id });
      if (!claimed.length) continue;
      const unclaim = kind === 'final' ? { paymentFinalReminderSentAt: null } : { paymentReminderSentAt: null };
      try {
        const mail = await buildPaymentReminder(ev.id, kind === 'final');
        if (!mail) throw new Error('event vanished');
        const r = await email.sendMail({ to: info.ownerEmail, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com', tag: 'payment-reminder' });
        console.log(`[lifecycle] payment reminder (${kind}) ${r.suppressed ? 'suppressed' : 'sent'} for ${ev.joinCode}`);
      } catch (e) {
        await db.update(events).set(unclaim).where(eq(events.id, ev.id));
        console.error(`[lifecycle] payment reminder ${ev.id} failed: ${(e as Error).message}`);
      }
    }
  }

  // SURVEY — 3 days after the event ended, not already sent.
  const surveyCandidates = await db.select().from(events).where(and(
    isNotNull(events.ownerUserId),
    isNull(events.feedbackSentAt),
    lte(events.expiresAt, now - SURVEY_DELAY_MS),
  ));
  for (const ev of surveyCandidates) {
    const info = await eventWithOwner(ev.id);
    if (!info) { await db.update(events).set({ feedbackSentAt: now }).where(eq(events.id, ev.id)); continue; }
    // The opt-out is held against the ACCOUNT, not this event: a host who asked us to stop sending
    // feedback requests asked once, and would otherwise be asked again by every event they ever run.
    const ownerId = info.ev.ownerUserId;
    // eventWithOwner inner-joins users, so this is never null in practice — but the column is
    // nullable, and an email we cannot check a preference for is one we must not send.
    if (!ownerId) { await db.update(events).set({ feedbackSentAt: now }).where(eq(events.id, ev.id)); continue; }
    const decision = await optionalSendDecision(ownerId, 'surveyEmail');
    if (decision === 'unknown') continue;                       // an unreadable preference is not consent
    if (decision === 'opted-out') { await db.update(events).set({ feedbackSentAt: now }).where(eq(events.id, ev.id)); continue; }
    const claimed = await db.update(events).set({ feedbackSentAt: now })
      .where(and(eq(events.id, ev.id), isNull(events.feedbackSentAt))).returning({ id: events.id });
    if (!claimed.length) continue;
    // Mint a survey token if the event doesn't have one yet.
    let token = info.ev.surveyToken;
    if (!token) { token = newToken(); await db.update(events).set({ surveyToken: token }).where(eq(events.id, ev.id)); }
    // Mint the thank-you discount here rather than at event creation, so we never create Stripe
    // objects for events that were cancelled or never happened. Optional by design — a Stripe
    // failure must not stop the survey going out.
    const reward = await ensureHostReward(ev.id).catch(() => null);
    // Only mention the slideshow when there is something to make one FROM. An event that was purged,
    // or that nobody shot anything at, must not be pointed at a feature that cannot work for it —
    // that reads as spam, not as a tip. The date is the event's own purge deadline, so the nudge is
    // useful rather than invented: on the common 7-day retention the host has about four days left.
    const [pc] = await db.select({ n: sql<number>`count(*)` }).from(photos).where(eq(photos.eventId, ev.id));
    const slideshow = slideshowOffer(info.ev, Number(pc?.n ?? 0), BASE());
    // The survey carries a discount code, which makes it commercial however warmly it is written —
    // so it gets a real unsubscribe link, not the mailto the service emails still use.
    const view = buildView(info.ev, info.ownerName, {
      surveyUrl: `${BASE()}/survey/${token}`,
      unsubUrl: await prefsUrlFor(ownerId, BASE()),
    });
    const mail = surveyEmail({ ...view, hostReward: reward ?? undefined, slideshow });
    try { await email.sendMail({ to: info.ownerEmail, subject: mail.subject, html: mail.html, text: mail.text, replyTo: 'support@snapdini.com' }); }
    catch (e) { await db.update(events).set({ feedbackSentAt: null }).where(eq(events.id, ev.id)); console.error(`[lifecycle] survey ${ev.id} failed: ${(e as Error).message}`); }
  }

  // GUEST DELIVERY — the three messages a guest can receive (guest-delivery.ts). It rides this
  // tick rather than bringing a timer of its own: the reveal instant every guest message is keyed
  // to is quantised onto the same 15-minute grid (shared/reveal.ts), so this is the finest schedule
  // any of it could have been promised on anyway. Its own errors are caught inside, so one
  // unreadable event cannot take the host-side sweep down with it.
  await guestSweep(now);

  // PHOTOS STILL ON PHONES — guests whose shots never arrived, and the host after the event
  // (pending-uploads.ts). Catches its own errors per event, like the guest sweep.
  await pendingUploadsSweep(now, { ownerOf: eventWithOwner });
}

export function startLifecycle(): void {
  if (!enabled()) { console.log('[lifecycle] disabled (set LIFECYCLE_EMAILS=1 to enable)'); return; }
  if (!email.enabled) { console.warn('[lifecycle] no email transport configured — sweep will no-op'); }
  if (!skipWriteSweep('lifecycle'))
    sweep().catch((e) => console.error('[lifecycle] sweep error:', (e as Error).message));
  const timer = setInterval(() => {
    if (skipWriteSweep('lifecycle')) return;
    void sweep().catch((e) => console.error('[lifecycle] sweep error:', (e as Error).message));
  }, SWEEP_MS);
  timer.unref?.();
  console.log('[lifecycle] customer lifecycle emails ENABLED (15-min sweep)');
}

// Review and test the unpaid-event payment reminders (lifecycle.ts) before switching them on.
// Run inside the app container:
//   npx tsx src/scripts/payment-reminders.ts --list
//       every live unpaid event that owes money, and which reminder the sweep would send now
//   npx tsx src/scripts/payment-reminders.ts --test you@example.com JOINCODE [--final]
//       sends the real reminder for that event, built from its live row, to YOU (subject [TEST]).
//       Nothing is recorded against the event, and the host is not emailed.
import { and, eq, gte, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../server/db';
import { events, users } from '../server/schema';
import { amountDueCents } from '../server/billing';
import { paymentReminderDue, buildPaymentReminder } from '../server/lifecycle';
import { sendMail } from '../server/email';

const args = process.argv.slice(2);
const fmt = (ms: number | null, tz?: string | null) => ms
  ? new Intl.DateTimeFormat('en-AU', { timeZone: tz || 'Australia/Brisbane', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms)) : '-';

async function list() {
  const now = Date.now();
  const rows = await db.select({ ev: events, email: users.email, isAdmin: users.isAdmin })
    .from(events).innerJoin(users, eq(users.id, events.ownerUserId)).where(and(
      isNotNull(events.ownerUserId), eq(events.paid, false), isNull(events.refundedAt),
      isNull(events.purgedAt), gte(events.expiresAt, now)));
  const owing = rows.map((r) => ({ ...r, due: amountDueCents(r.ev) })).filter((r) => r.due > 0)
    .sort((a, b) => a.ev.startsAt - b.ev.startsAt);
  if (!owing.length) { console.log('No live unpaid events owe anything.'); return; }
  for (const r of owing) {
    const kind = paymentReminderDue(r.ev, r.due, now);
    console.log([
      `${r.ev.joinCode}  ${r.ev.name}`,
      `  owner ${r.email}${r.isAdmin ? ' (ADMIN: skipped)' : ''}`,
      `  starts ${fmt(r.ev.startsAt, r.ev.timezone)} (${r.ev.timezone})   booked ${fmt(r.ev.createdAt)} AEST`,
      `  guests ${r.ev.guestCap}, due $${(r.due / 100).toFixed(2)}`,
      `  sent: first ${fmt(r.ev.paymentReminderSentAt)}, final ${fmt(r.ev.paymentFinalReminderSentAt)}`,
      `  the sweep would send now: ${kind ?? 'nothing'}`,
    ].join('\n'));
  }
}

async function test(to: string, code: string, final: boolean) {
  const [ev] = await db.select().from(events).where(eq(events.joinCode, code.toUpperCase()));
  if (!ev) throw new Error(`no event ${code}`);
  const mail = await buildPaymentReminder(ev.id, final);
  if (!mail) throw new Error('event has no owner');
  if (mail.dueCents <= 0) console.warn('note: this event owes nothing; the amount will read $0.00');
  const r = await sendMail({ to, subject: `[TEST] ${mail.subject}`, html: mail.html, text: mail.text,
    replyTo: 'support@snapdini.com', tag: 'payment-reminder-test', always: true });
  console.log(`sent ${final ? 'final' : 'first'} reminder for ${ev.joinCode} to ${to} via ${r.provider} (${r.messageId ?? 'no id'})`);
}

(async () => {
  if (args[0] === '--list') await list();
  else if (args[0] === '--test' && args[1] && args[2]) await test(args[1], args[2], args.includes('--final'));
  else { console.error('usage: --list | --test <to> <JOINCODE> [--final]'); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.error((e as Error).message); process.exit(1); });

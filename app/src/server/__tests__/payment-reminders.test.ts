// An event booked on a paid plan whose checkout never finished refuses every guest. These pin when
// the host is reminded (once a day after booking, once more inside 3 days of the start, never twice
// in a day, never for an event that is paid, refunded, over or internal) and what the email says.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { paymentReminderDue } from '../lifecycle';
import { paymentReminderEmail } from '../lifecycle-emails';

const H = 3_600_000, D = 24 * H;
const NOW = Date.UTC(2026, 11, 6, 12);
const row = (x: Partial<Parameters<typeof paymentReminderDue>[0]> = {}) => ({
  ownerUserId: 'u1', paid: false, refundedAt: null, purgedAt: null,
  createdAt: NOW - 2 * D, startsAt: NOW + 12 * D, expiresAt: NOW + 15 * D,
  paymentReminderSentAt: null, paymentFinalReminderSentAt: null, ...x,
});

describe('when a payment reminder is due', () => {
  test('first reminder a day after booking, for an event more than 3 days away', () => {
    assert.equal(paymentReminderDue(row(), 9000, NOW), 'first');
    assert.equal(paymentReminderDue(row({ createdAt: NOW - 20 * H }), 9000, NOW), null);
  });
  test('first reminder only once', () => {
    assert.equal(paymentReminderDue(row({ paymentReminderSentAt: NOW - 3 * D }), 9000, NOW), null);
  });
  test('final reminder inside the last 3 days, including while the event is running', () => {
    assert.equal(paymentReminderDue(row({ startsAt: NOW + 2 * D, paymentReminderSentAt: NOW - 5 * D }), 9000, NOW), 'final');
    assert.equal(paymentReminderDue(row({ startsAt: NOW - H, paymentReminderSentAt: NOW - 5 * D }), 9000, NOW), 'final');
  });
  test('a late booking gets the final reminder without waiting a day, but not while still at checkout', () => {
    assert.equal(paymentReminderDue(row({ createdAt: NOW - 3 * H, startsAt: NOW + D }), 9000, NOW), 'final');
    assert.equal(paymentReminderDue(row({ createdAt: NOW - 30 * 60_000, startsAt: NOW + D }), 9000, NOW), null);
  });
  test('never two reminders within the same day', () => {
    assert.equal(paymentReminderDue(row({ startsAt: NOW + 2 * D, paymentReminderSentAt: NOW - 5 * H }), 9000, NOW), null);
  });
  test('final reminder only once', () => {
    assert.equal(paymentReminderDue(row({ startsAt: NOW + D, paymentFinalReminderSentAt: NOW - D }), 9000, NOW), null);
  });
  test('nothing owed, paid, refunded, purged, over, or no owner: never', () => {
    assert.equal(paymentReminderDue(row(), 0, NOW), null);
    assert.equal(paymentReminderDue(row({ paid: true }), 9000, NOW), null);
    assert.equal(paymentReminderDue(row({ refundedAt: NOW - D }), 9000, NOW), null);
    assert.equal(paymentReminderDue(row({ purgedAt: NOW - D }), 9000, NOW), null);
    assert.equal(paymentReminderDue(row({ startsAt: NOW - 3 * D, expiresAt: NOW - H }), 9000, NOW), null);
    assert.equal(paymentReminderDue(row({ ownerUserId: null }), 9000, NOW), null);
  });
});

describe('the payment reminder email', () => {
  const v = { ownerName: 'Priya', eventName: 'Gala & Awards', datesLabel: 'Fri 18 – Mon 21 Dec 2026',
    guestCap: 150, amountLabel: 'A$90.00', payUrl: 'https://snapdini.com/admin/ABC123?pay=1', final: false };
  test('says guests cannot join, the amount, and links to the event page without a code', () => {
    const m = paymentReminderEmail(v);
    assert.match(m.html, /won&#39;t be able to join|won't be able to join/);
    assert.match(m.html, /A\$90\.00/);
    assert.match(m.html, /https:\/\/snapdini\.com\/admin\/ABC123\?pay=1/);
    assert.doesNotMatch(m.html, /admin\/ABC123#/);   // no organizer code in an emailed link
    assert.match(m.text, /To pay: A\$90\.00/);
  });
  test('escapes the event name in HTML and keeps it raw in text', () => {
    const m = paymentReminderEmail(v);
    assert.match(m.html, /Gala &amp; Awards/);
    assert.match(m.text, /Gala & Awards/);
    assert.doesNotMatch(m.text, /&amp;/);
  });
  test('the final reminder has its own subject', () => {
    assert.notEqual(paymentReminderEmail({ ...v, final: true }).subject, paymentReminderEmail(v).subject);
    assert.match(paymentReminderEmail({ ...v, final: true }).subject, /can't join yet/);
  });
});

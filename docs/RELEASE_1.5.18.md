# Snapdini 1.5.18 — unpaid events: tell the host, remind them, and let them change the plan

An event booked on a paid plan whose checkout was never finished refuses every guest ("This event
isn't active yet"). Until now nothing told the host, so a host could design and print a poster for
an event nobody could join.

## For hosts

- **The event page says so.** An unpaid event shows an "Awaiting payment" badge and a banner
  explaining that guests can't join until it's paid, with a **Finish payment** button. The Share
  screen and the Poster tile repeat the warning. After paying, the page confirms by itself while
  Stripe's confirmation arrives.
- **Change the plan before paying, up or down.** An unpaid event's guests, shots, video, length,
  frame shapes and photo storage can all be changed in the setup walk-through, with the live price,
  ending in "Save and pay" or "Save, and pay later". A plan that becomes free (10 guests or fewer) is
  active straight away. Once an event is paid its plan can only be upgraded, as before.
- **Payment reminder emails.** At most two per unpaid event: one about a day after booking (if the
  event is more than three days away) and a final one inside the last three days or while it is
  running. Never two in a day, never within two hours of booking, and never for an event that is
  paid, refunded or over. They are switched on with `PAYMENT_REMINDER_EMAILS=1` (requires
  `LIFECYCLE_EMAILS=1`).
- The "nearly there" check-in email is no longer sent for an unpaid event.

## For operators

- Site admin's events list shows **Unpaid · $X due** instead of a dash.
- `src/scripts/payment-reminders.ts --list` lists the unpaid events that would be reminded, and
  `--test <address> <CODE> [--final]` sends a [TEST] copy of an event's real reminder.

## Fixes

- **Upgrades on an unpaid event.** The upgrade route priced a step up from the event's current plan
  as though it had been paid for: an upgrade that changed nothing came to $0 and marked the event
  paid, and a small one charged only the step. Unpaid events now change their plan through
  `/api/billing/replan` and pay the full price at checkout. No production event had been affected.
- Changing an unpaid plan expires any checkout still open for the old plan, so it can't be paid
  afterwards.
- Checkout, the host page, site admin and the reminder email now take the amount due from one
  function, so they can't disagree.

Migration `0075_payment_reminders` adds two nullable columns to `events`. New optional setting:
`PAYMENT_REMINDER_EMAILS`.

## Validation

- Backend unit suite (1,374 tests, including the reminder timing rules and email content);
  frontend typecheck (0 errors) and unit suite (1,621 tests).
- On the dev deployment: the banner, badge and warnings on desktop and phone; Finish payment opens a
  Stripe test checkout for the right amount and a completed test payment activates the event; plan
  changed down, up and to a free size through the API and through the walk-through; downgrades
  refused once paid; a stale checkout expired by a plan change; upgrades refused on unpaid events.
- Reminder emails rendered from a real event and delivered through the production Mailgun domain.

## Upgrade

Use the normal upgrade procedure and version `1.5.18`. Replace both app and web images; the
migration runs on boot. If your compose file is a local copy rather than the repository's, add
`- PAYMENT_REMINDER_EMAILS=${PAYMENT_REMINDER_EMAILS:-}` to the app's `environment:` list (each variable
is passed explicitly). Add `PAYMENT_REMINDER_EMAILS=1` to `.env` when ready to send reminders (run
`--list` first: every currently unpaid event that is due one is emailed on the next sweep).

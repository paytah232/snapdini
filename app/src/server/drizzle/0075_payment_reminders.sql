-- Payment reminders for events that were booked on a paid plan but never paid for (lifecycle.ts).
-- Until paid, every guest who scans the QR is refused ("isn't active yet"), and nothing told the
-- host. Two one-shot guards, claimed atomically like the other lifecycle emails: the first reminder
-- (a day after booking) and the final one (inside the last three days before the event).
ALTER TABLE events ADD COLUMN IF NOT EXISTS payment_reminder_sent_at bigint;--> statement-breakpoint
ALTER TABLE events ADD COLUMN IF NOT EXISTS payment_final_reminder_sent_at bigint;

# Snapdini 1.5.20 — uploads that get through

Guests at venues with weak signal now get their photos and videos to the event more reliably. Hosts
hear about any shots that are still stuck on a guest's phone after the event.

## Guests

- **Smaller pieces, three at a time.** Photos and videos upload in pieces of about 1 MB (512 KB on a
  slow connection), up to three at once, so a weak connection finishes pieces instead of timing out
  on big ones.
- **One stuck shot no longer holds up the rest.** A capture whose upload keeps dropping steps aside
  and retries later while the shots behind it go through.
- **Uploads finish after the tab closes (Android Chrome).** A guest who closes the camera with shots
  still waiting has them sent in the background when the phone is back online, using the browser's
  Background Sync. Other browsers carry on as before: the shots stay saved on the phone and send the
  next time the guest opens the link.
- **Longer clips.** There is no size limit on a video, and clips may run up to 30 minutes.
- **A reminder email.** A guest who left an email and asked for their photos is emailed once if
  shots taken more than two hours ago still haven't reached us, asking them to reopen the link.

## Hosts

- **"Photos still waiting" email.** Three hours after an event ends, if any guests still have
  shots on their phones that haven't reached Snapdini, the host is emailed once with how many
  guests and shots, why it happens, and the guests' names (names only) to reach out to. Reopening
  the event link is all a guest needs to do.

## Under the hood

- The upload rate limit counts per guest (600 requests a minute) rather than per venue IP, so a
  whole venue sharing one Wi-Fi is not throttled together.
- The report-only Content-Security-Policy now lists the Google Ads hosts its tags load, and
  unreadable CSP reports log their shape.

## Deploying

No migration. In your own `docker-compose.yml`, change the app's defaults to
`MAX_VIDEO_SIZE_MB=${MAX_VIDEO_SIZE_MB:-0}` (0 = no cap) and
`VIDEO_HARD_MAX_SECONDS=${VIDEO_HARD_MAX_SECONDS:-1800}`. Replace the
`Content-Security-Policy-Report-Only` line in `nginx/default.conf` with the release's. Deploy by
`IMAGE_TAG=1.5.20`. Rollback: `IMAGE_TAG=1.5.19`.

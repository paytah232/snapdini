# Snapdini 1.5.19 — security maintenance

No change to what hosts or guests see. This release moves every container onto the December Node.js
security release and updates two dependencies flagged by the daily audit.

## Security

- **Node.js 22.24.0.** The `node:22-alpine` base image is re-pinned by digest
  (`sha256:2dcba0c1…`, Node 22.24.0, Alpine 3.25) in `app/Dockerfile`, `app/Dockerfile.dev` and
  `web/Dockerfile`. Checked on the new base: argon2 password hashing, sharp image processing and
  ffmpeg.
- **cross-spawn 7.0.6 → 7.1.2** (app, pulled in by argon2's `cross-env`). The advisories affect
  Windows only; Snapdini runs on Linux.
- **dompurify 3.4.18 → 3.5.1** (web, pulled in by jsPDF for the poster). The affected path is
  jsPDF's `.html()`, which Snapdini does not call.

## Still open, assessed

- SvelteKit GHSA-3r8g (high) affects experimental remote functions, which Snapdini does not use; it
  is fixed by the SvelteKit 3 line in 1.6.0.
- The remaining low/moderate advisories (SvelteKit, cookie, esbuild, minimatch, deepmerge) are
  unreachable in Snapdini and carry documented exceptions until 2026-12-28.

## Deploying

Image-only change: no migration, no new environment variables. Deploy by `IMAGE_TAG=1.5.19`.
Rollback: `IMAGE_TAG=1.5.18`.

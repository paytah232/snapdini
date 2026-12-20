# Snapdini 1.5.21 — uploads resume as soon as the signal returns

A fix to 1.5.20.

## Guests

- **Uploads resume the moment a phone is back online.** In 1.5.20, a guest whose phone regained
  signal could wait 20 seconds or more before their waiting shots started to send (nothing was lost;
  they were still saved on the phone). They now start again straight away, as they did before 1.5.20.

## Deploying

Image-only change: no migration, no new environment variables, no compose or nginx change. Deploy by
`IMAGE_TAG=1.5.21`. Rollback: `IMAGE_TAG=1.5.20`.

// Uploads from a real guest are rate-limited per guest, not per venue IP (guest-upload-limit.ts).
//
// Real requests through a real Express app and the real express-rate-limit, wired the way index.ts
// wires them: identify → IP backstop (skipping proven guests) → per-guest limiter. Only the
// database lookup is a stand-in, and limits are shrunk (backstop 3, per guest 5) so a test can
// cross them. Every request comes from the same address, which is the venue-Wi-Fi case exactly.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import rateLimit from 'express-rate-limit';
import type { AddressInfo } from 'node:net';
import { guestUploadLimits } from '../guest-upload-limit';

const GUESTS: Record<string, string> = { 'token-ana': 'p-ana', 'token-ben': 'p-ben' };

async function venue(fn: (post: (path: string, token?: string) => Promise<number>, lookups: string[]) => Promise<void>) {
  const lookups: string[] = [];
  const gate = guestUploadLimits(async (token) => {
    lookups.push(token);
    if (token === 'token-db-down') throw new Error('connection refused');
    return GUESTS[token] ?? null;
  }, 5);
  const backstop = rateLimit({ windowMs: 60_000, limit: 3, standardHeaders: false, legacyHeaders: false,
    skip: (req) => gate.isGuestUpload(req) });
  const app = express();
  app.use('/api', gate.identify, backstop, gate.perGuest);
  app.post('/api/photos/chunk', (_req, res) => { res.json({ ok: true }); });
  app.post('/api/photos', (_req, res) => { res.json({ ok: true }); });
  app.post('/api/feedback', (_req, res) => { res.json({ ok: true }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  const post = async (path: string, token?: string) => (await fetch(`http://127.0.0.1:${port}/api${path}`, {
    method: 'POST', headers: token ? { 'X-Session-Token': token } : {} })).status;
  try { await fn(post, lookups); } finally { server.close(); }
}

const times = async (n: number, f: () => Promise<number>) => { const out: number[] = []; for (let i = 0; i < n; i++) out.push(await f()); return out; };

describe('guest upload limit', () => {
  test('a proven guest goes past the IP backstop, up to their own limit', () => {
    return venue(async (post) => {
      assert.deepEqual(await times(6, () => post('/photos/chunk', 'token-ana')), [200, 200, 200, 200, 200, 429]);
    });
  });

  test('each guest at the venue has their own budget', () => {
    return venue(async (post) => {
      await times(5, () => post('/photos/chunk', 'token-ana'));
      assert.deepEqual(await times(5, () => post('/photos', 'token-ben')), [200, 200, 200, 200, 200]);
    });
  });

  test('a made-up token, or none, stays on the IP backstop', () => {
    return venue(async (post) => {
      assert.deepEqual(await times(2, () => post('/photos/chunk', 'token-nobody')), [200, 200]);
      assert.deepEqual(await times(2, () => post('/photos/chunk')), [200, 429]);
    });
  });

  test('a real token on a path that is not an upload is counted by IP as before', () => {
    return venue(async (post) => {
      assert.deepEqual(await times(4, () => post('/feedback', 'token-ana')), [200, 200, 200, 429]);
    });
  });

  test('a failed lookup serves the request on the backstop instead of failing it', () => {
    return venue(async (post) => {
      assert.deepEqual(await times(4, () => post('/photos/chunk', 'token-db-down')), [200, 200, 200, 429]);
    });
  });

  test('a guest is looked up once, not once per piece', () => {
    return venue(async (post, lookups) => {
      await times(5, () => post('/photos/chunk', 'token-ana'));
      assert.deepEqual(lookups, ['token-ana']);
    });
  });
});

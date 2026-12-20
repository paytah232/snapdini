/* UPLOADS FROM A REAL GUEST ARE COUNTED PER GUEST, NOT PER VENUE.
 *
 *  The camera sends media in ~1 MB pieces (it was 5 MB), because a weak phone signal drops a 5 MB
 *  request part-way through and loses the lot: December 2026, a 150-guest event, three guests on
 *  mobile data left 11 photos on their phones after every attempt died at 10-49 seconds. Smaller
 *  pieces fix that and cost requests: a 6 MB photo is now seven POSTs instead of three. Through the
 *  per-IP backstop, a venue on one Wi-Fi address would then hit 600/min at roughly 85 photos a
 *  minute, which is an ordinary dance floor.
 *
 *  So an upload POST that carries the session token of a real participant skips the IP backstop and
 *  meets its own limit keyed by that participant. The token is checked (by `lookup`, the database in
 *  index.ts) before it is believed, cached a minute so a 200-piece clip is not 200 lookups; anything
 *  else — no token, a made-up one, a failed lookup — stays on the IP backstop exactly as before, so
 *  this opens nothing to an outsider. */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';

const UPLOAD_PATHS = new Set(['/photos', '/photos/chunk', '/photos/complete']);

export function guestUploadLimits(lookup: (token: string) => Promise<string | null>, limit = 600) {
  const cache = new Map<string, { id: string | null; until: number }>();
  const proven = new WeakMap<Request, string>();

  async function guestFor(req: Request): Promise<string | null> {
    if (req.method !== 'POST' || !UPLOAD_PATHS.has(req.path)) return null;
    const token = req.get('x-session-token');
    if (!token || token.length > 200) return null;
    const now = Date.now();
    const hit = cache.get(token);
    if (hit && hit.until > now) return hit.id;
    const id = await lookup(token);
    // A miss is cached briefly too, so a client hammering with a bad token costs one lookup a burst.
    if (cache.size > 5000) cache.clear();
    cache.set(token, { id, until: now + (id ? 60_000 : 10_000) });
    return id;
  }

  /** Runs first: marks the request as a proven guest's upload, or leaves it alone. Never fails it. */
  const identify: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
    try { const id = await guestFor(req); if (id) proven.set(req, id); }
    catch { /* unknown guest: the IP backstop applies, as it always did */ }
    next();
  };

  const perGuest = rateLimit({
    windowMs: 60 * 1000, limit,
    standardHeaders: 'draft-7', legacyHeaders: false,
    message: { error: 'Too many requests — slow down.' },
    skip: (req) => !proven.has(req),
    keyGenerator: (req) => `guest:${proven.get(req)}`,
  });

  /** For the IP backstop's `skip`: this request is counted per guest instead. */
  const isGuestUpload = (req: Request) => proven.has(req);

  return { identify, perGuest, isGuestUpload };
}

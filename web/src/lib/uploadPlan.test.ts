import { describe, expect, it } from 'vitest';
import {
  BASE_CHUNK_SIZE, LEGACY_CHUNK_SIZE, MAX_PIECES, SLOW_CHUNK_SIZE,
  chunkSizeFor, concurrencyFor, nextUpload, nextWake, retryDelayMs, slowConnection,
} from './uploadPlan';

const MB = 1024 * 1024;

describe('piece size', () => {
  it('is 1 MB for an ordinary photo, so a dropped connection loses one small piece', () => {
    expect(chunkSizeFor(6 * MB)).toBe(BASE_CHUNK_SIZE);
    expect(chunkSizeFor(6 * MB, { effectiveType: '4g' })).toBe(BASE_CHUNK_SIZE);
  });
  it('halves on a slow or data-saving connection', () => {
    expect(chunkSizeFor(6 * MB, { effectiveType: '3g' })).toBe(SLOW_CHUNK_SIZE);
    expect(chunkSizeFor(6 * MB, { effectiveType: '2g' })).toBe(SLOW_CHUNK_SIZE);
    expect(chunkSizeFor(6 * MB, { saveData: true })).toBe(SLOW_CHUNK_SIZE);
  });
  it('grows for a huge clip so no upload needs more than MAX_PIECES pieces', () => {
    for (const size of [200 * MB, 2048 * MB, 8192 * MB]) {
      const c = chunkSizeFor(size, { effectiveType: '2g' });
      expect(Math.ceil(size / c)).toBeLessThanOrEqual(MAX_PIECES);
      expect(c % (256 * 1024)).toBe(0);
    }
  });
  it('is always smaller than the size every older upload used', () => {
    expect(chunkSizeFor(6 * MB)).toBeLessThan(LEGACY_CHUNK_SIZE);
  });
  it('reads an absent connection API as an ordinary connection', () => {
    expect(slowConnection(undefined)).toBe(false);
    expect(slowConnection({ effectiveType: '4g' })).toBe(false);
    expect(slowConnection({ effectiveType: '3g' })).toBe(true);
    expect(slowConnection({ effectiveType: 'slow-2g' })).toBe(true);
  });
});

describe('parallel uploads', () => {
  it('sends several at once, fewer on a weak signal', () => {
    expect(concurrencyFor(undefined)).toBe(3);
    expect(concurrencyFor({ effectiveType: '4g' })).toBe(3);
    expect(concurrencyFor({ effectiveType: '3g' })).toBe(2);
    expect(concurrencyFor({ effectiveType: '2g' })).toBe(1);
    expect(concurrencyFor({ saveData: true })).toBe(1);
  });
});

describe('a failing capture steps aside', () => {
  it('waits out its retry delay while the next capture goes', () => {
    const now = 1_000_000;
    const queue = [
      { id: 'stuck', status: 'pending', nextAttemptAt: now + 5000 },
      { id: 'next', status: 'pending' },
    ];
    expect(nextUpload(queue, now)?.id).toBe('next');
    expect(nextUpload(queue, now + 5000)?.id).toBe('stuck');
  });
  it('skips captures that are uploading, done or in error', () => {
    const queue = [{ status: 'uploading' }, { status: 'done' }, { status: 'error' }];
    expect(nextUpload(queue, 0)).toBeUndefined();
  });
  it('wakes the queue when the soonest delay ends', () => {
    const now = 10;
    expect(nextWake([{ status: 'pending', nextAttemptAt: 50 }, { status: 'pending', nextAttemptAt: 30 }], now)).toBe(30);
    expect(nextWake([{ status: 'pending' }, { status: 'done', nextAttemptAt: 30 }], now)).toBeNull();
  });
  it('backs off longer each time, capped at a minute', () => {
    expect(retryDelayMs(1)).toBe(2000);
    expect(retryDelayMs(4)).toBe(6000);
    expect(retryDelayMs(1000)).toBe(60_000);
  });
});

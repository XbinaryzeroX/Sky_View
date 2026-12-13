import { describe, expect, it } from 'vitest';
import { isRefusal, TileBreaker } from '../src/shared/tileBreaker';

describe('TileBreaker', () => {
  it('pauses after a run of refusals and resumes after the cooldown', () => {
    const b = new TileBreaker();
    for (let i = 0; i < 7; i++) b.record(false, 1000);
    expect(b.paused(1000)).toBe(false);
    b.record(false, 1000);
    expect(b.paused(1000)).toBe(true);
    expect(b.paused(1000 + 59_999)).toBe(true);
    expect(b.paused(1000 + 60_000)).toBe(false);
  });

  it('does not pause when most requests succeed', () => {
    const b = new TileBreaker();
    for (let i = 0; i < 40; i++) b.record(i % 3 !== 0, 0);
    expect(b.paused(0)).toBe(false);
  });

  it('doubles the cooldown on repeated pauses, capped at 15 minutes, and a success resets it', () => {
    const b = new TileBreaker();
    let t = 0;
    const trip = () => { for (let i = 0; i < 8; i++) b.record(false, t); const s = b.state(t); t = s.pausedUntil ?? t; return s; };
    expect(trip().pausedUntil).toBe(60_000);
    expect(trip().pausedUntil! - 60_000).toBe(120_000);
    for (let i = 0; i < 6; i++) trip();
    const capped = b.state(t - 1);
    expect(capped.trips).toBe(8);
    b.record(false, t);
    for (let i = 0; i < 7; i++) b.record(false, t);
    expect(b.state(t).pausedUntil! - t).toBe(15 * 60_000);
    t = b.state(t).pausedUntil!;
    b.record(true, t);
    expect(b.state(t).trips).toBe(0);
  });

  it('ignores replies that arrive while paused', () => {
    const b = new TileBreaker();
    for (let i = 0; i < 8; i++) b.record(false, 0);
    for (let i = 0; i < 30; i++) b.record(false, 10);
    expect(b.state(10)).toMatchObject({ trips: 1, recentOutcomes: 0 });
  });
});

describe('isRefusal', () => {
  it('counts unreadable replies, 429 and server errors, not missing tiles', () => {
    expect(isRefusal(undefined)).toBe(true);
    expect(isRefusal(0)).toBe(true);
    expect(isRefusal(429)).toBe(true);
    expect(isRefusal(503)).toBe(true);
    expect(isRefusal(404)).toBe(false);
    expect(isRefusal(200)).toBe(false);
  });
});

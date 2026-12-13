// Pause for a tile host that is refusing us. Terrascope's WMTS answers a burst with HTTP 429 from its load balancer
// and that reply carries no CORS headers, so in the renderer it arrives as a bare network error (net::ERR_FAILED)
// and the shared Retry-After cooldown in feeds/http.ts never sees it (measured 2026-12-06: 74 of 114 and later 132
// of 134 tile requests refused while curl from the same address got "429 Too Many Requests"). Repeated requests keep
// the address throttled, so after a run of refusals we stop asking for a while and let coarser imagery show.

export interface TileBreakerOptions {
  /** Outcomes remembered when deciding to pause. */
  window: number;
  /** Refusals within the window needed before pausing. */
  minFailures: number;
  /** Share of the window that must be refusals (0–1). */
  failureRatio: number;
  baseCooldownMs: number;
  maxCooldownMs: number;
}

export const TILE_BREAKER_DEFAULTS: TileBreakerOptions = { window: 20, minFailures: 8, failureRatio: 0.5, baseCooldownMs: 60_000, maxCooldownMs: 15 * 60_000 };

export interface TileBreakerState { paused: boolean; pausedUntil: number | null; trips: number; recentFailures: number; recentOutcomes: number }

export class TileBreaker {
  private outcomes: boolean[] = [];
  private until = 0;
  private trips = 0;
  constructor(private readonly opts: TileBreakerOptions = TILE_BREAKER_DEFAULTS) {}

  /** True while requests should not be sent. */
  paused(now: number): boolean {
    return now < this.until;
  }

  record(ok: boolean, now: number): void {
    // Replies to requests sent before the pause began are not new evidence.
    if (this.paused(now)) return;
    if (ok) {
      this.trips = 0;
      this.outcomes.push(true);
    } else this.outcomes.push(false);
    if (this.outcomes.length > this.opts.window) this.outcomes.shift();
    const failures = this.outcomes.filter((o) => !o).length;
    if (failures >= this.opts.minFailures && failures >= this.opts.failureRatio * this.outcomes.length) {
      this.trips++;
      this.until = now + Math.min(this.opts.maxCooldownMs, this.opts.baseCooldownMs * 2 ** (this.trips - 1));
      this.outcomes = [];
    }
  }

  state(now: number): TileBreakerState {
    return {
      paused: this.paused(now),
      pausedUntil: this.paused(now) ? this.until : null,
      trips: this.trips,
      recentFailures: this.outcomes.filter((o) => !o).length,
      recentOutcomes: this.outcomes.length,
    };
  }
}

/**
 * Whether a failed tile request counts as the host refusing us. An HTTP status means the browser could read the
 * reply: only 429 and 5xx count. No status (0 or missing) is the CORS-less 429 or a dropped connection.
 */
export function isRefusal(status: number | undefined | null): boolean {
  if (status == null || status === 0) return true;
  return status === 429 || status >= 500;
}

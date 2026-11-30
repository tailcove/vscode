import { ApiError, type HotspotsResult } from './api';
import { HotspotIndex } from './hotspots';

/**
 * The hotspots of the source being shown, fetched once for the whole source and kept until the next refresh. Editors
 * read from here; only the timer and the Refresh command go to the network. A failed refresh keeps the last results.
 */

export type RefreshOutcome =
  | { kind: 'ok' }
  | { kind: 'skipped' }
  | { kind: 'unauthorized' }
  | { kind: 'forbidden'; message: string }
  | { kind: 'notFound'; message: string }
  | { kind: 'rateLimited'; retryAfterMs: number | null }
  | { kind: 'offline'; message: string };

export interface CacheEntry {
  sourceId: string;
  days: number;
  result: HotspotsResult;
  index: HotspotIndex;
  fetchedAt: number;
}

export type FetchHotspots = (sourceId: string, days: number) => Promise<HotspotsResult>;

export class HotspotCache {
  private entry: CacheEntry | null = null;
  private inFlight: { key: string; promise: Promise<RefreshOutcome> } | null = null;
  private failures = 0;
  private lastFailure: string | null = null;

  constructor(
    private readonly fetchHotspots: FetchHotspots,
    private readonly now: () => number = Date.now,
  ) {}

  /** The cached results for this source and window, or null when there are none yet. */
  get(sourceId: string, days: number): CacheEntry | null {
    return this.entry !== null && this.entry.sourceId === sourceId && this.entry.days === days ? this.entry : null;
  }

  /** Why the last refresh failed, while the counts on screen are from an earlier one. */
  get staleReason(): string | null {
    return this.lastFailure;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }

  clear(): void {
    this.entry = null;
    this.failures = 0;
    this.lastFailure = null;
  }

  /** Fetches the source's hotspots. Calls for the same source and window while one is running share it. */
  refresh(sourceId: string, days: number): Promise<RefreshOutcome> {
    const key = `${sourceId}|${days}`;

    if (this.inFlight !== null && this.inFlight.key === key) {
      return this.inFlight.promise;
    }

    const promise = this.load(sourceId, days).finally(() => {
      if (this.inFlight?.promise === promise) {
        this.inFlight = null;
      }
    });
    this.inFlight = { key, promise };

    return promise;
  }

  private async load(sourceId: string, days: number): Promise<RefreshOutcome> {
    try {
      const result = await this.fetchHotspots(sourceId, days);

      // Another source may have been chosen while this one loaded; its answer must not land on top.
      if (this.inFlight !== null && this.inFlight.key !== `${sourceId}|${days}`) {
        return { kind: 'skipped' };
      }

      this.entry = { sourceId, days, result, index: new HotspotIndex(result.hotspots), fetchedAt: this.now() };
      this.failures = 0;
      this.lastFailure = null;

      return { kind: 'ok' };
    } catch (error) {
      const outcome = outcomeFor(error);

      if (outcome.kind === 'unauthorized' || outcome.kind === 'notFound' || outcome.kind === 'forbidden') {
        // Nothing left to show for this source with this token.
        if (this.entry?.sourceId === sourceId) {
          this.entry = null;
        }

        this.failures = 0;
        this.lastFailure = null;
      } else {
        this.failures++;
        this.lastFailure = outcome.kind === 'offline' ? outcome.message : 'Tailcove asked us to slow down';
      }

      return outcome;
    }
  }
}

export function outcomeFor(error: unknown): RefreshOutcome {
  if (!(error instanceof ApiError)) {
    return { kind: 'offline', message: error instanceof Error ? error.message : String(error) };
  }

  switch (error.kind) {
    case 'unauthorized':
      return { kind: 'unauthorized' };
    case 'forbidden':
      return { kind: 'forbidden', message: error.message };
    case 'notFound':
      return { kind: 'notFound', message: error.message };
    case 'rateLimited':
      return { kind: 'rateLimited', retryAfterMs: error.retryAfterMs };
    default:
      return { kind: 'offline', message: error.message };
  }
}

const MINUTE = 60_000;
const FIRST_RETRY_MS = 30_000;

/**
 * When to try again. A good answer waits the full refresh interval. A network or server failure retries sooner, backing
 * off (30 s, 1 min, 2 min, ...) but never later than the interval. A 429 waits at least what `Retry-After` says.
 * Answers that need the person (signed out, no access, source gone) stop the timer: null.
 */
export function nextRefreshDelay(outcome: RefreshOutcome, refreshMinutes: number, consecutiveFailures: number): number | null {
  const interval = Math.max(1, refreshMinutes) * MINUTE;

  switch (outcome.kind) {
    case 'ok':
    case 'skipped':
      return interval;
    case 'offline':
      return Math.min(interval, FIRST_RETRY_MS * 2 ** Math.max(0, Math.min(consecutiveFailures - 1, 10)));
    case 'rateLimited':
      return Math.max(outcome.retryAfterMs ?? interval, 1000);
    case 'unauthorized':
    case 'forbidden':
    case 'notFound':
      return null;
  }
}

/**
 * Remembers which problems the person has already been told about, so a timer that keeps failing doesn't keep
 * popping up the same message. A good refresh forgets them all.
 */
export class NoticeGate {
  private readonly shown = new Set<string>();

  shouldShow(kind: string): boolean {
    if (this.shown.has(kind)) {
      return false;
    }

    this.shown.add(kind);

    return true;
  }

  reset(): void {
    this.shown.clear();
  }
}

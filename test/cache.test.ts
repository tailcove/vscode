import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, parseHotspots, type HotspotsResult } from '../src/api';
import { HotspotCache, NoticeGate, nextRefreshDelay, outcomeFor } from '../src/cache';
import { hotspotsBody } from './helpers';

const RESULT = parseHotspots(hotspotsBody, 'src_01', 7);

function cacheWith(answers: Array<HotspotsResult | Error>) {
  const calls: Array<[string, number]> = [];
  const cache = new HotspotCache(
    async (sourceId, days) => {
      calls.push([sourceId, days]);
      const answer = answers.shift();

      if (answer === undefined) {
        throw new Error('no answer left');
      }

      if (answer instanceof Error) {
        throw answer;
      }

      return answer;
    },
    () => 1000,
  );

  return { cache, calls };
}

describe('HotspotCache', () => {
  it('fetches once and serves the result for that source and window', async () => {
    const { cache, calls } = cacheWith([RESULT]);

    assert.equal(cache.get('src_01', 7), null);
    assert.deepEqual(await cache.refresh('src_01', 7), { kind: 'ok' });

    const entry = cache.get('src_01', 7);
    assert.ok(entry !== null);
    assert.equal(entry.fetchedAt, 1000);
    assert.equal(entry.index.forPath('app/Jobs/ChargeCard.php').length, 2);
    assert.equal(cache.get('src_01', 14), null);
    assert.equal(cache.get('src_02', 7), null);
    assert.equal(calls.length, 1);
  });

  it('shares a refresh that is already running', async () => {
    const { cache, calls } = cacheWith([RESULT]);

    const [a, b] = await Promise.all([cache.refresh('src_01', 7), cache.refresh('src_01', 7)]);

    assert.deepEqual(a, { kind: 'ok' });
    assert.deepEqual(b, { kind: 'ok' });
    assert.equal(calls.length, 1);
  });

  it('drops an answer for a source that is no longer wanted', async () => {
    const { cache } = cacheWith([RESULT, { ...RESULT, sourceId: 'src_02' }]);

    const first = cache.refresh('src_01', 7);
    const second = cache.refresh('src_02', 7);

    assert.deepEqual(await first, { kind: 'skipped' });
    assert.deepEqual(await second, { kind: 'ok' });
    assert.equal(cache.get('src_01', 7), null);
    assert.ok(cache.get('src_02', 7) !== null);
  });

  it('keeps the last results through network trouble and counts the failures', async () => {
    const { cache } = cacheWith([RESULT, new ApiError('network', "Couldn't reach Tailcove"), new ApiError('server', 'Tailcove answered 502.', 502), RESULT]);

    await cache.refresh('src_01', 7);
    assert.deepEqual(await cache.refresh('src_01', 7), { kind: 'offline', message: "Couldn't reach Tailcove" });
    assert.deepEqual(await cache.refresh('src_01', 7), { kind: 'offline', message: 'Tailcove answered 502.' });

    assert.ok(cache.get('src_01', 7) !== null);
    assert.equal(cache.consecutiveFailures, 2);
    assert.equal(cache.staleReason, 'Tailcove answered 502.');

    await cache.refresh('src_01', 7);
    assert.equal(cache.consecutiveFailures, 0);
    assert.equal(cache.staleReason, null);
  });

  it('keeps results on a 429 and passes Retry-After on', async () => {
    const { cache } = cacheWith([RESULT, new ApiError('rateLimited', 'slow down', 429, 30_000)]);

    await cache.refresh('src_01', 7);

    assert.deepEqual(await cache.refresh('src_01', 7), { kind: 'rateLimited', retryAfterMs: 30_000 });
    assert.ok(cache.get('src_01', 7) !== null);
  });

  it('forgets the source on 401, 403 and 404', async () => {
    for (const error of [new ApiError('unauthorized', 'x', 401), new ApiError('forbidden', 'no ability', 403), new ApiError('notFound', 'gone', 404)]) {
      const { cache } = cacheWith([RESULT, error]);
      await cache.refresh('src_01', 7);

      const outcome = await cache.refresh('src_01', 7);

      assert.notEqual(outcome.kind, 'ok');
      assert.equal(cache.get('src_01', 7), null);
      assert.equal(cache.staleReason, null);
    }
  });

  it('clears everything on sign-out', async () => {
    const { cache } = cacheWith([RESULT]);
    await cache.refresh('src_01', 7);

    cache.clear();

    assert.equal(cache.get('src_01', 7), null);
  });
});

describe('outcomeFor', () => {
  it('maps errors to outcomes', () => {
    assert.deepEqual(outcomeFor(new ApiError('unauthorized', 'x', 401)), { kind: 'unauthorized' });
    assert.deepEqual(outcomeFor(new ApiError('forbidden', 'needs issues:read', 403)), { kind: 'forbidden', message: 'needs issues:read' });
    assert.deepEqual(outcomeFor(new ApiError('notFound', 'gone', 404)), { kind: 'notFound', message: 'gone' });
    assert.deepEqual(outcomeFor(new ApiError('rateLimited', 'x', 429, null)), { kind: 'rateLimited', retryAfterMs: null });
    assert.deepEqual(outcomeFor(new ApiError('badResponse', 'odd')), { kind: 'offline', message: 'odd' });
    assert.deepEqual(outcomeFor(new TypeError('boom')), { kind: 'offline', message: 'boom' });
    assert.deepEqual(outcomeFor('text'), { kind: 'offline', message: 'text' });
  });
});

describe('nextRefreshDelay', () => {
  it('waits the refresh interval after a good answer, at least a minute', () => {
    assert.equal(nextRefreshDelay({ kind: 'ok' }, 5, 0), 300_000);
    assert.equal(nextRefreshDelay({ kind: 'ok' }, 0, 0), 60_000);
  });

  it('backs off after network failures but never past the interval', () => {
    const offline = { kind: 'offline', message: 'x' } as const;

    assert.equal(nextRefreshDelay(offline, 5, 1), 30_000);
    assert.equal(nextRefreshDelay(offline, 5, 2), 60_000);
    assert.equal(nextRefreshDelay(offline, 5, 3), 120_000);
    assert.equal(nextRefreshDelay(offline, 5, 4), 240_000);
    assert.equal(nextRefreshDelay(offline, 5, 5), 300_000);
    assert.equal(nextRefreshDelay(offline, 5, 50), 300_000);
  });

  it('waits what Retry-After says, even past the interval', () => {
    assert.equal(nextRefreshDelay({ kind: 'rateLimited', retryAfterMs: 600_000 }, 5, 1), 600_000);
    assert.equal(nextRefreshDelay({ kind: 'rateLimited', retryAfterMs: 0 }, 5, 1), 1000);
    assert.equal(nextRefreshDelay({ kind: 'rateLimited', retryAfterMs: null }, 5, 1), 300_000);
  });

  it('stops when the person has to act', () => {
    assert.equal(nextRefreshDelay({ kind: 'unauthorized' }, 5, 0), null);
    assert.equal(nextRefreshDelay({ kind: 'forbidden', message: '' }, 5, 0), null);
    assert.equal(nextRefreshDelay({ kind: 'notFound', message: '' }, 5, 0), null);
  });
});

describe('NoticeGate', () => {
  it('shows each kind of notice once until reset', () => {
    const gate = new NoticeGate();

    assert.equal(gate.shouldShow('forbidden'), true);
    assert.equal(gate.shouldShow('forbidden'), false);
    assert.equal(gate.shouldShow('notFound:src_01'), true);

    gate.reset();
    assert.equal(gate.shouldShow('forbidden'), true);
  });
});

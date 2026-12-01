import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, TailcoveApi, clampDays, normalizeApiUrl, parseHotspots, parseRetryAfter } from '../src/api';
import { fakeFetch, hotspotsBody } from './helpers';

const NOW = Date.parse('2026-11-30T12:00:00Z');

function client(replies: Parameters<typeof fakeFetch>[0], baseUrl = 'https://tailcove.dev/api/v1/') {
  const fake = fakeFetch(replies);
  const api = new TailcoveApi({ baseUrl, userAgent: 'tailcove-vscode/0.1.0 (linux)', fetch: fake.fetch, now: () => NOW });

  return { api, requests: fake.requests };
}

async function rejectsWith(promise: Promise<unknown>, kind: ApiError['kind']): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ApiError, `expected an ApiError, got ${String(error)}`);
    assert.equal(error.kind, kind);

    return error;
  }

  assert.fail(`expected a ${kind} error`);
}

describe('device sign-in requests', () => {
  it('asks for a code as the vscode client with the machine name', async () => {
    const { api, requests } = client([
      {
        status: 200,
        body: {
          device_code: 'dev-123',
          user_code: 'BCDF-GHJK',
          verification_uri: 'https://tailcove.dev/cli/activate',
          verification_uri_complete: 'https://tailcove.dev/cli/activate?code=BCDF-GHJK',
          expires_in: 600,
          interval: 5,
        },
      },
    ]);

    const code = await api.startDeviceLogin('my-laptop');

    assert.deepEqual(code, {
      deviceCode: 'dev-123',
      userCode: 'BCDF-GHJK',
      verificationUri: 'https://tailcove.dev/cli/activate',
      verificationUriComplete: 'https://tailcove.dev/cli/activate?code=BCDF-GHJK',
      expiresIn: 600,
      interval: 5,
    });
    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/cli/device');
    assert.equal(requests[0]?.init.method, 'POST');
    assert.deepEqual(JSON.parse(requests[0]?.init.body ?? ''), { device_name: 'my-laptop', purpose: 'editor' });
    assert.equal(requests[0]?.init.headers['Content-Type'], 'application/json');
    assert.equal(requests[0]?.init.headers['User-Agent'], 'tailcove-vscode/0.1.0 (linux)');
    assert.equal(requests[0]?.init.headers['Authorization'], undefined);
  });

  it('falls back to the plain verification uri and default timings', async () => {
    const { api } = client([{ status: 200, body: { device_code: 'd', user_code: 'U', verification_uri: 'https://tailcove.dev/cli/activate' } }]);

    const code = await api.startDeviceLogin('host');

    assert.equal(code.verificationUriComplete, 'https://tailcove.dev/cli/activate');
    assert.equal(code.expiresIn, 600);
    assert.equal(code.interval, 5);
  });

  it('reports a refused code request with the server description', async () => {
    const { api } = client([{ status: 400, body: { error: 'invalid_request', error_description: 'device_name must be a string.' } }]);

    const error = await rejectsWith(api.startDeviceLogin('host'), 'server');
    assert.equal(error.message, 'device_name must be a string.');
  });

  it('rejects a code answer with missing fields', async () => {
    const { api } = client([{ status: 200, body: { user_code: 'X' } }]);

    await rejectsWith(api.startDeviceLogin('host'), 'badResponse');
  });

  it('reads each poll answer', async () => {
    const { api, requests } = client([
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 400, body: { error: 'slow_down', interval: 10 } },
      { status: 429, body: { error: 'slow_down' } },
      { status: 429, body: {} },
      { status: 400, body: { error: 'access_denied' } },
      { status: 400, body: { error: 'expired_token' } },
      { status: 500, body: { message: 'Server Error' } },
      {
        status: 200,
        body: {
          token: '1|secret',
          token_type: 'Bearer',
          abilities: ['sources:read', 'issues:read', 'logs:read'],
          team: { id: 'team_01', name: 'Acme' },
          user: { id: 'usr_01', name: 'Sam' },
        },
      },
    ]);

    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'pending' });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'slowDown', interval: 10 });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'slowDown', interval: null });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'slowDown', interval: null });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'denied' });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'expired' });
    assert.deepEqual(await api.pollToken('dev-123'), { kind: 'failed', message: 'Server Error' });
    assert.deepEqual(await api.pollToken('dev-123'), {
      kind: 'approved',
      account: {
        token: '1|secret',
        abilities: ['sources:read', 'issues:read', 'logs:read'],
        team: { id: 'team_01', name: 'Acme' },
        user: { id: 'usr_01', name: 'Sam' },
      },
    });
    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/cli/token');
    assert.deepEqual(JSON.parse(requests[0]?.init.body ?? ''), { device_code: 'dev-123' });
  });

  it('treats an approval without a token as a failure', async () => {
    const { api } = client([{ status: 200, body: { token_type: 'Bearer' } }]);

    assert.equal((await api.pollToken('d')).kind, 'failed');
  });
});

describe('sources', () => {
  it('sends the bearer token and reads the list', async () => {
    const { api, requests } = client([
      {
        status: 200,
        body: {
          data: [
            { id: 'src_01', name: 'Checkout API', platform: 'laravel' },
            { id: 'src_02', name: 'Web', platform: null },
            { name: 'no id, skipped' },
          ],
        },
      },
    ]);

    const sources = await api.listSources('tok');

    assert.deepEqual(sources, [
      { id: 'src_01', name: 'Checkout API', platform: 'laravel', environment: null, repository: null },
      { id: 'src_02', name: 'Web', platform: null, environment: null, repository: null },
    ]);
    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/sources');
    assert.equal(requests[0]?.init.method, 'GET');
    assert.equal(requests[0]?.init.headers['Authorization'], 'Bearer tok');
    assert.equal(requests[0]?.init.headers['Accept'], 'application/json');
  });

  it('follows next links on the same server', async () => {
    const { api, requests } = client([
      { status: 200, body: { data: [{ id: 'src_01', name: 'A' }], links: { next: 'https://tailcove.dev/api/v1/sources?page=2' } } },
      { status: 200, body: { data: [{ id: 'src_02', name: 'B' }], links: { next: '/api/v1/sources?page=3' } } },
      { status: 200, body: { data: [{ id: 'src_03', name: 'C' }], links: { next: null } } },
    ]);

    const sources = await api.listSources('tok');

    assert.deepEqual(
      sources.map((source) => source.id),
      ['src_01', 'src_02', 'src_03'],
    );
    assert.equal(requests[1]?.url, 'https://tailcove.dev/api/v1/sources?page=2');
    assert.equal(requests[2]?.url, 'https://tailcove.dev/api/v1/sources?page=3');
  });

  it('never sends the token to a next link on another server', async () => {
    const { api, requests } = client([{ status: 200, body: { data: [{ id: 'src_01', name: 'A' }], links: { next: 'https://evil.example/steal' } } }]);

    const sources = await api.listSources('tok');

    assert.equal(sources.length, 1);
    assert.equal(requests.length, 1);
  });

  it('rejects a body without a data list', async () => {
    const { api } = client([{ status: 200, body: { sources: [] } }]);

    await rejectsWith(api.listSources('tok'), 'badResponse');
  });
});

describe('code hotspots', () => {
  it('asks for the window and parses groups', async () => {
    const { api, requests } = client([{ status: 200, body: hotspotsBody }]);

    const result = await api.codeHotspots('tok', 'src_01', 7);

    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/sources/src_01/code-hotspots?days=7');
    assert.equal(result.hotspots.length, 3);
    assert.equal(result.hotspots[0]?.line, 42);
    assert.equal(result.hotspots[0]?.issues[0]?.title, 'CardDeclined: insufficient funds');
    assert.equal(result.hotspots[1]?.line, null);
    assert.equal(result.days, 7);
    assert.equal(result.truncated, false);
  });

  it('clamps days and passes a path', async () => {
    const { api, requests } = client([{ status: 200, body: { data: [], meta: { days: 30, truncated: true } } }]);

    const result = await api.codeHotspots('tok', 'src_01', 90, 'app/Models/User.php');

    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/sources/src_01/code-hotspots?days=30&path=app%2FModels%2FUser.php');
    assert.equal(result.truncated, true);
  });

  it('maps each failure status to its kind', async () => {
    const cases: Array<[number, ApiError['kind']]> = [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'notFound'],
      [429, 'rateLimited'],
      [500, 'server'],
      [502, 'server'],
    ];

    for (const [status, kind] of cases) {
      const { api } = client([{ status, body: { message: 'nope' } }]);
      await rejectsWith(api.codeHotspots('tok', 'src_01', 7), kind);
    }
  });

  it('keeps the server message for a 403 and reads Retry-After on a 429', async () => {
    const forbidden = client([{ status: 403, body: { message: 'Invalid ability provided.' } }]);
    const error = await rejectsWith(forbidden.api.codeHotspots('tok', 'src_01', 7), 'forbidden');
    assert.equal(error.message, 'Invalid ability provided.');

    const limited = client([{ status: 429, headers: { 'Retry-After': '42' } }]);
    const rateLimited = await rejectsWith(limited.api.codeHotspots('tok', 'src_01', 7), 'rateLimited');
    assert.equal(rateLimited.retryAfterMs, 42_000);
  });

  it('turns a thrown fetch into a network error', async () => {
    const { api } = client([new TypeError('fetch failed')]);

    const error = await rejectsWith(api.codeHotspots('tok', 'src_01', 7), 'network');
    assert.match(error.message, /fetch failed/);
  });

  it('rethrows the abort when the caller cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    const { api } = client([new Error('This operation was aborted')]);

    await assert.rejects(api.codeHotspots('tok', 'src_01', 7, undefined, abort.signal), (error: unknown) => !(error instanceof ApiError));
  });

  it('rejects a 200 that is not JSON', async () => {
    const { api } = client([{ status: 200, body: '<html>' }]);

    await rejectsWith(api.codeHotspots('tok', 'src_01', 7), 'badResponse');
  });
});

describe('parsing helpers', () => {
  it('normalizes the api url', () => {
    assert.equal(normalizeApiUrl('https://tailcove.dev/api/v1///'), 'https://tailcove.dev/api/v1');
    assert.equal(normalizeApiUrl('  '), 'https://tailcove.dev/api/v1');
  });

  it('clamps days to 1..30', () => {
    assert.equal(clampDays(0), 1);
    assert.equal(clampDays(31), 30);
    assert.equal(clampDays(7.4), 7);
    assert.equal(clampDays(Number.NaN), 7);
  });

  it('reads Retry-After as seconds or a date', () => {
    assert.equal(parseRetryAfter('120', NOW), 120_000);
    assert.equal(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW), 30_000);
    assert.equal(parseRetryAfter(new Date(NOW - 30_000).toUTCString(), NOW), 0);
    assert.equal(parseRetryAfter(null, NOW), null);
    assert.equal(parseRetryAfter('soon', NOW), null);
  });

  it('skips malformed groups and issues, and cleans paths', () => {
    const result = parseHotspots(
      {
        data: [
          { line: 3 },
          { path: './src\\app.ts', line: 0, occurrences: -1, issues: [{ id: 'iss_1', url: 'https://tailcove.dev/x', occurrences: 2 }, { id: 'no url' }] },
          'junk',
        ],
      },
      'src_fallback',
      7,
    );

    assert.equal(result.sourceId, 'src_fallback');
    assert.equal(result.days, 7);
    assert.equal(result.hotspots.length, 1);
    assert.deepEqual(result.hotspots[0], {
      path: 'src/app.ts',
      line: null,
      occurrences: 2,
      lastSeen: '',
      issues: [{ id: 'iss_1', title: 'Untitled issue', occurrences: 2, lastSeen: '', url: 'https://tailcove.dev/x' }],
      commit: null,
    });
    assert.deepEqual(result.unmatched, { count: 0, examples: [] });
    assert.equal(result.codeLinksUrl, null);
  });
});

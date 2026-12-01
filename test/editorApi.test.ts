import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, TailcoveApi, parseHotspots, parseIssueDetail, parseRealtimeConfig } from '../src/api';
import { fakeFetch, hotspotsBody } from './helpers';

function client(replies: Parameters<typeof fakeFetch>[0]) {
  const fake = fakeFetch(replies);
  const api = new TailcoveApi({ baseUrl: 'https://tailcove.dev/api/v1', userAgent: 'tailcove-vscode/0.2.0 (linux)', fetch: fake.fetch });

  return { api, requests: fake.requests };
}

const detailBody = {
  data: {
    id: 'iss_01',
    title: 'CardDeclined: insufficient funds',
    status: 'open',
    occurrences_count: 1200,
    first_seen: '2026-11-01T00:00:00.000Z',
    last_seen: '2026-11-30T10:00:00.000Z',
    url: 'https://tailcove.dev/sources/src_01/issues/iss_01',
    culprit: { path: 'app/Jobs/ChargeCard.php', line: 42 },
    latest: { ts: '2026-11-30T10:00:00.000Z', level: 'error', message: 'Card declined', host: 'web-1' },
    stack: [
      { function: 'handle', path: 'app/Jobs/ChargeCard.php', file: '/var/www/html/app/Jobs/ChargeCard.php', line: 42, column: null, in_app: true },
      { function: 'call', path: null, file: '/var/www/html/vendor/x.php', line: 9, column: null, in_app: false },
      'junk',
    ],
    recent: [{ ts: '2026-11-30T10:00:00.000Z', level: 'error', message: 'Card declined', host: 'web-1' }, null],
    can_write: true,
  },
};

describe('new hotspot fields', () => {
  it('reads the commit, the unmatched paths and the code links page', () => {
    const body = {
      ...hotspotsBody,
      data: [{ ...hotspotsBody.data[0], commit: 'ABCDEF1234567' }, { ...hotspotsBody.data[2], commit: 'not a sha; rm -rf' }],
      meta: { ...hotspotsBody.meta, unmatched: { count: 4, examples: ['/srv/a.php', '/srv/b.php', '/srv/c.php', '/srv/d.php'] }, code_links_url: 'https://tailcove.dev/sources/src_01/settings#code-links' },
    };
    const result = parseHotspots(body, 'src_01', 7);

    assert.equal(result.hotspots[0]?.commit, 'abcdef1234567');
    assert.equal(result.hotspots[1]?.commit, null);
    assert.deepEqual(result.unmatched, { count: 4, examples: ['/srv/a.php', '/srv/b.php', '/srv/c.php'] });
    assert.equal(result.codeLinksUrl, 'https://tailcove.dev/sources/src_01/settings#code-links');
  });

  it('reads a source repository in lower case', async () => {
    const { api } = client([{ status: 200, body: { data: [{ id: 'src_01', name: 'Staging', platform: 'laravel', environment: 'staging', repository: 'Acme/CarNetwork' }] } }]);

    assert.deepEqual(await api.listSources('tok'), [{ id: 'src_01', name: 'Staging', platform: 'laravel', environment: 'staging', repository: 'acme/carnetwork' }]);
  });
});

describe('issue details', () => {
  it('fetches and parses an issue', async () => {
    const { api, requests } = client([{ status: 200, body: detailBody }]);
    const detail = await api.issueDetail('tok', 'src_01', 'iss_01');

    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/sources/src_01/issues/iss_01');
    assert.equal(detail.occurrencesCount, 1200);
    assert.deepEqual(detail.culprit, { path: 'app/Jobs/ChargeCard.php', line: 42 });
    assert.equal(detail.stack.length, 2);
    assert.equal(detail.stack[0]?.inApp, true);
    assert.equal(detail.stack[1]?.path, null);
    assert.equal(detail.recent.length, 1);
    assert.equal(detail.canWrite, true);
  });

  it('rejects an answer without an id or url', () => {
    assert.throws(() => parseIssueDetail({ data: { id: 'iss_01' } }), ApiError);
    assert.throws(() => parseIssueDetail('nope'), ApiError);
  });
});

describe('changing issues', () => {
  it('posts a resolve with an idempotency key', async () => {
    const { api, requests } = client([{ status: 200, body: { data: { id: 'iss_01', status: 'resolved' } } }]);

    assert.equal(await api.changeIssue('tok', 'src_01', 'iss_01', 'resolve'), 'resolved');
    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/sources/src_01/issues/iss_01/resolve');
    assert.equal(requests[0]?.init.method, 'POST');
    assert.match(requests[0]?.init.headers['Idempotency-Key'] ?? '', /^[0-9a-f-]{36}$/);
    assert.deepEqual(JSON.parse(requests[0]?.init.body ?? ''), {});
  });

  it('sends the ignore mode and count', async () => {
    const { api, requests } = client([{ status: 200, body: { data: { id: 'iss_01', status: 'ignored' } } }]);

    await api.changeIssue('tok', 'src_01', 'iss_01', 'ignore', { mode: 'events', events: 100 });
    assert.deepEqual(JSON.parse(requests[0]?.init.body ?? ''), { mode: 'events', events: 100 });
  });

  it('turns a 403 into forbidden', async () => {
    const { api } = client([{ status: 403, body: { message: 'This token cannot change issues.' } }]);

    await assert.rejects(api.changeIssue('tok', 'src_01', 'iss_01', 'reopen'), (error: unknown) => error instanceof ApiError && error.kind === 'forbidden');
  });

  it('asks for write access at sign-in only when told to', async () => {
    const code = { status: 200, body: { device_code: 'd', user_code: 'U', verification_uri: 'https://tailcove.dev/cli/activate' } };
    const { api, requests } = client([code, code]);

    await api.startDeviceLogin('host', undefined, 'write');
    await api.startDeviceLogin('host');
    assert.deepEqual(JSON.parse(requests[0]?.init.body ?? ''), { device_name: 'host', purpose: 'editor', access: 'write' });
    assert.deepEqual(JSON.parse(requests[1]?.init.body ?? ''), { device_name: 'host', purpose: 'editor' });
  });
});

describe('realtime', () => {
  it('reads the socket settings, or null when the server has none', async () => {
    const { api } = client([
      { status: 200, body: { data: { enabled: true, key: 'app-key', host: 'ws.tailcove.dev', port: 443, scheme: 'https' } } },
      { status: 404, body: { message: 'Not found' } },
    ]);

    assert.deepEqual(await api.realtimeConfig('tok'), { enabled: true, key: 'app-key', host: 'ws.tailcove.dev', port: 443, scheme: 'https' });
    assert.equal(await api.realtimeConfig('tok'), null);
  });

  it('treats a disabled or incomplete answer as no socket', () => {
    assert.equal(parseRealtimeConfig({ data: { enabled: false, key: 'k', host: 'h' } }), null);
    assert.equal(parseRealtimeConfig({ data: { enabled: true, host: 'h' } }), null);
    assert.equal(parseRealtimeConfig({ data: { enabled: true, key: 'k', host: 'h', scheme: 'http' } })?.port, 80);
  });

  it('asks for a channel signature', async () => {
    const { api, requests } = client([{ status: 200, body: { auth: 'app-key:abc' } }, { status: 200, body: {} }]);

    assert.equal(await api.realtimeAuth('tok', '123.456', 'private-source.src_01.issues'), 'app-key:abc');
    assert.equal(requests[0]?.url, 'https://tailcove.dev/api/v1/realtime/auth?socket_id=123.456&channel_name=private-source.src_01.issues');
    await assert.rejects(api.realtimeAuth('tok', '1.2', 'c'), ApiError);
  });
});

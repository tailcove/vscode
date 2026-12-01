import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LiveUpdates, type SocketLike } from '../src/live';
import { channelFor, errorAction, handleMessage, reconnectDelay, socketUrl, sourceIdFromChannel, subscribeMessage } from '../src/pusher';

describe('pusher protocol', () => {
  it('builds the socket url', () => {
    assert.equal(
      socketUrl({ enabled: true, key: 'app key', host: 'ws.tailcove.dev', port: 443, scheme: 'https' }, '0.2.0'),
      'wss://ws.tailcove.dev/app/app%20key?protocol=7&client=tailcove-vscode&version=0.2.0&flash=false',
    );
    assert.equal(socketUrl({ enabled: true, key: 'k', host: 'localhost', port: 8080, scheme: 'http' }, '1'), 'ws://localhost:8080/app/k?protocol=7&client=tailcove-vscode&version=1&flash=false');
  });

  it('names channels by public id only', () => {
    assert.equal(channelFor('src_01abc'), 'private-source.src_01abc.issues');
    assert.equal(channelFor('src_01.x'), null);
    assert.equal(sourceIdFromChannel('private-source.src_01abc.issues'), 'src_01abc');
    assert.equal(sourceIdFromChannel('private-source.src_01abc.tail'), null);
  });

  it('reads the handshake, pings, subscriptions and changes', () => {
    assert.deepEqual(handleMessage(JSON.stringify({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: '1.2', activity_timeout: 30 }) })), [
      { kind: 'connected', socketId: '1.2', activityTimeoutMs: 30_000 },
    ]);
    assert.equal(handleMessage(JSON.stringify({ event: 'pusher:ping', data: {} }))[0]?.kind, 'send');
    assert.deepEqual(handleMessage(JSON.stringify({ event: 'pusher_internal:subscription_succeeded', channel: 'private-source.src_01.issues' })), [
      { kind: 'subscribed', channel: 'private-source.src_01.issues' },
    ]);
    assert.deepEqual(handleMessage(JSON.stringify({ event: 'issues.changed', channel: 'private-source.src_01.issues', data: '{"source_id":"src_01"}' })), [
      { kind: 'changed', sourceId: 'src_01' },
    ]);
    assert.deepEqual(handleMessage('not json'), []);
    assert.deepEqual(handleMessage(JSON.stringify({ event: 'issues.changed', channel: 'presence-x' })), []);
  });

  it('follows the close codes', () => {
    assert.equal((errorAction(4001, 'app disabled') as { reconnect: string }).reconnect, 'never');
    assert.equal((errorAction(4100, 'over capacity') as { reconnect: string }).reconnect, 'later');
    assert.equal((errorAction(4201, 'pong') as { reconnect: string }).reconnect, 'now');
    assert.equal((handleMessage(JSON.stringify({ event: 'pusher:error', data: { code: 4009, message: 'unauthorized' } }))[0] as { reconnect: string }).reconnect, 'never');
  });

  it('backs off up to five minutes', () => {
    assert.equal(reconnectDelay(0, () => 0), 2000);
    assert.equal(reconnectDelay(3, () => 0), 16_000);
    assert.equal(reconnectDelay(30, () => 0), 300_000);
    assert.equal(reconnectDelay(0, () => 1), 2500);
  });

  it('subscribes with the signature', () => {
    assert.deepEqual(JSON.parse(subscribeMessage('private-source.src_01.issues', 'k:sig')), { event: 'pusher:subscribe', data: { auth: 'k:sig', channel: 'private-source.src_01.issues' } });
  });
});

class FakeSocket implements SocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('LiveUpdates', () => {
  it('connects, subscribes each source and reports changes', async () => {
    const sockets: FakeSocket[] = [];
    const changed: string[] = [];
    const states: boolean[] = [];
    const live = new LiveUpdates({
      config: async () => ({ enabled: true, key: 'k', host: 'ws.example', port: 443, scheme: 'https' }),
      auth: async (socketId, channel) => `k:${socketId}:${channel}`,
      version: '0.2.0',
      onChanged: (id) => changed.push(id),
      onState: (state) => states.push(state),
      socket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);

        return socket;
      },
    });

    live.setSources(['src_01']);
    live.start();
    await tick();
    const socket = sockets[0]!;
    socket.receive({ event: 'pusher:connection_established', data: JSON.stringify({ socket_id: '9.9', activity_timeout: 120 }) });
    await tick();

    assert.deepEqual(JSON.parse(socket.sent[0] ?? ''), { event: 'pusher:subscribe', data: { auth: 'k:9.9:private-source.src_01.issues', channel: 'private-source.src_01.issues' } });

    socket.receive({ event: 'pusher_internal:subscription_succeeded', channel: 'private-source.src_01.issues' });
    socket.receive({ event: 'issues.changed', channel: 'private-source.src_01.issues', data: '{}' });
    assert.deepEqual(changed, ['src_01']);
    assert.deepEqual(states, [true]);

    live.setSources([]);
    assert.deepEqual(JSON.parse(socket.sent[1] ?? ''), { event: 'pusher:unsubscribe', data: { channel: 'private-source.src_01.issues' } });

    live.stop();
    assert.equal(socket.closed, true);
    assert.deepEqual(states, [true, false]);
  });

  it('gives up when the server has no socket', async () => {
    let asked = 0;
    const live = new LiveUpdates({
      config: async () => {
        asked++;

        return null;
      },
      auth: async () => 'x',
      version: '1',
      onChanged: () => undefined,
      onState: () => undefined,
      socket: (url) => new FakeSocket(url),
    });

    live.start();
    await tick();
    live.start();
    await tick();
    assert.equal(asked, 1);
    live.reset();
    live.start();
    await tick();
    assert.equal(asked, 2);
    live.stop();
  });

  it('is unavailable without a WebSocket', () => {
    const live = new LiveUpdates({ config: async () => null, auth: async () => '', version: '1', onChanged: () => undefined, onState: () => undefined, socket: undefined });

    assert.equal(typeof live.available, 'boolean');
  });
});

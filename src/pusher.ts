import type { RealtimeConfig } from './api';

/**
 * The few parts of the Pusher protocol (version 7, what Tailcove's Reverb server speaks) the live updates need:
 * connect, sign in to one private channel per source, hear `issues.changed`, keep the connection alive. Pure: the
 * socket and the timers live in live.ts.
 */

export type PusherAction =
  | { kind: 'connected'; socketId: string; activityTimeoutMs: number }
  | { kind: 'send'; message: string }
  | { kind: 'subscribed'; channel: string }
  | { kind: 'changed'; sourceId: string }
  /** `reconnect`: never (the server refused us for good), later (back off) or now. */
  | { kind: 'error'; code: number | null; message: string; reconnect: 'never' | 'later' | 'now' };

export const CHANGED_EVENT = 'issues.changed';

export function socketUrl(config: RealtimeConfig, version: string): string {
  const scheme = config.scheme === 'http' ? 'ws' : 'wss';
  const query = new URLSearchParams({ protocol: '7', client: 'tailcove-vscode', version, flash: 'false' });

  return `${scheme}://${hostWithPort(config)}/app/${encodeURIComponent(config.key)}?${query.toString()}`;
}

function hostWithPort(config: RealtimeConfig): string {
  const host = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
  const defaultPort = config.scheme === 'http' ? 80 : 443;

  return config.port === defaultPort ? host : `${host}:${config.port}`;
}

/** Public ids only, so nothing odd ever ends up in a channel name. */
export function channelFor(sourceId: string): string | null {
  return /^src_[0-9a-z]{1,64}$/i.test(sourceId) ? `private-source.${sourceId}.issues` : null;
}

export function sourceIdFromChannel(channel: string): string | null {
  const match = /^private-source\.(src_[0-9a-z]{1,64})\.issues$/i.exec(channel);

  return match?.[1] ?? null;
}

export function subscribeMessage(channel: string, auth: string): string {
  return JSON.stringify({ event: 'pusher:subscribe', data: { auth, channel } });
}

export function unsubscribeMessage(channel: string): string {
  return JSON.stringify({ event: 'pusher:unsubscribe', data: { channel } });
}

export const PING_MESSAGE = JSON.stringify({ event: 'pusher:ping', data: {} });

const PONG_MESSAGE = JSON.stringify({ event: 'pusher:pong', data: {} });

/** What one message from the server asks of us. Unknown or malformed messages ask nothing. */
export function handleMessage(raw: string): PusherAction[] {
  let message: unknown;

  try {
    message = JSON.parse(raw);
  } catch {
    return [];
  }

  if (typeof message !== 'object' || message === null) {
    return [];
  }

  const { event, channel } = message as { event?: unknown; channel?: unknown };
  const data = parseData((message as { data?: unknown }).data);

  switch (event) {
    case 'pusher:connection_established': {
      const socketId = typeof data['socket_id'] === 'string' ? data['socket_id'] : null;
      const timeout = typeof data['activity_timeout'] === 'number' && data['activity_timeout'] > 0 ? data['activity_timeout'] : 120;

      return socketId === null ? [] : [{ kind: 'connected', socketId, activityTimeoutMs: Math.min(timeout, 600) * 1000 }];
    }
    case 'pusher:ping':
      return [{ kind: 'send', message: PONG_MESSAGE }];
    case 'pusher_internal:subscription_succeeded':
      return typeof channel === 'string' ? [{ kind: 'subscribed', channel }] : [];
    case 'pusher:error':
      return [errorAction(typeof data['code'] === 'number' ? data['code'] : null, typeof data['message'] === 'string' ? data['message'] : 'The live connection was refused.')];
    case CHANGED_EVENT: {
      const sourceId = typeof channel === 'string' ? sourceIdFromChannel(channel) : null;

      return sourceId === null ? [] : [{ kind: 'changed', sourceId }];
    }
    default:
      return [];
  }
}

/** Pusher's close codes: 4000-4099 don't come back, 4100-4199 back off, 4200-4299 reconnect now. */
export function errorAction(code: number | null, message: string): PusherAction {
  if (code !== null && code >= 4000 && code < 4100) {
    return { kind: 'error', code, message, reconnect: 'never' };
  }

  if (code !== null && code >= 4200 && code < 4300) {
    return { kind: 'error', code, message, reconnect: 'now' };
  }

  return { kind: 'error', code, message, reconnect: 'later' };
}

/** 2 s, 4 s, 8 s ... up to 5 minutes, with up to a quarter of random spread so windows don't reconnect together. */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(300_000, 2000 * 2 ** Math.max(0, Math.min(attempt, 20)));

  return Math.round(base * (1 + random() * 0.25));
}

function parseData(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);

      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

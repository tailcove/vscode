import type { RealtimeConfig } from './api';
import {
  PING_MESSAGE,
  channelFor,
  errorAction,
  handleMessage,
  reconnectDelay,
  socketUrl,
  subscribeMessage,
  unsubscribeMessage,
  type PusherAction,
} from './pusher';

/** The part of the WHATWG WebSocket this uses. Node 22 and newer have one built in; older hosts don't, and then live updates stay off. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type SocketFactory = (url: string) => SocketLike;

export interface LiveOptions {
  config: () => Promise<RealtimeConfig | null>;
  auth: (socketId: string, channel: string) => Promise<string>;
  version: string;
  /** A source's issues changed on the server. */
  onChanged: (sourceId: string) => void;
  /** Connected and listening, or not. */
  onState: (live: boolean) => void;
  socket?: SocketFactory;
}

const OPEN = 1;

/** The built-in WebSocket when the host has one. */
export function builtInSocketFactory(): SocketFactory | null {
  const ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;

  return typeof ctor === 'function' ? (url) => new ctor(url) : null;
}

/**
 * One connection per window to Tailcove's WebSocket server, with a private channel per source being shown. It only
 * says "something changed"; the counts are still fetched over HTTP. Reconnects with a backoff; stops for good when the
 * server says no (Pusher 4000-4099) or has no WebSocket.
 */
export class LiveUpdates {
  private socket: SocketLike | null = null;
  private socketId: string | null = null;
  private wanted = new Set<string>();
  private subscribed = new Set<string>();
  private attempt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private pongTimer: NodeJS.Timeout | undefined;
  private activityMs = 120_000;
  private stopped = true;
  /** The server has no WebSocket or refused us for good: don't ask again until reset(). */
  private gaveUp = false;
  private live = false;
  private readonly factory: SocketFactory | null;

  constructor(private readonly options: LiveOptions) {
    this.factory = options.socket ?? builtInSocketFactory();
  }

  get available(): boolean {
    return this.factory !== null;
  }

  get connected(): boolean {
    return this.live;
  }

  /** The sources to listen to. Changing the list subscribes and unsubscribes on the open connection. */
  setSources(sourceIds: readonly string[]): void {
    this.wanted = new Set(sourceIds.map(channelFor).filter((channel): channel is string => channel !== null));

    if (this.socket === null || this.socketId === null) {
      return;
    }

    for (const channel of this.subscribed) {
      if (!this.wanted.has(channel)) {
        this.socket.send(unsubscribeMessage(channel));
        this.subscribed.delete(channel);
      }
    }

    void this.subscribeAll();
  }

  start(): void {
    if (this.factory === null || !this.stopped || this.gaveUp) {
      return;
    }

    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  /** Forget a refusal, for a new sign-in or server. */
  reset(): void {
    this.gaveUp = false;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.closeSocket();
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.factory === null) {
      return;
    }

    let config: RealtimeConfig | null;

    try {
      config = await this.options.config();
    } catch {
      this.scheduleReconnect();

      return;
    }

    if (config === null) {
      // The server has no WebSocket (or an older one): polling it is.
      this.stopped = true;
      this.gaveUp = true;

      return;
    }

    if (this.stopped) {
      return;
    }

    let socket: SocketLike;

    try {
      socket = this.factory(socketUrl(config, this.options.version));
    } catch {
      this.scheduleReconnect();

      return;
    }

    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.socket === socket && typeof event.data === 'string') {
        this.bumpIdle();
        this.apply(handleMessage(event.data));
      }
    };
    socket.onclose = (event) => {
      if (this.socket !== socket) {
        return;
      }

      this.closeSocket();
      const action = errorAction(typeof event.code === 'number' && event.code >= 4000 ? event.code : null, 'closed');

      if (action.kind === 'error' && action.reconnect === 'never') {
        this.stopped = true;
        this.gaveUp = true;
      } else if (action.kind === 'error' && action.reconnect === 'now') {
        this.attempt = 0;
        this.scheduleReconnect(0);
      } else {
        this.scheduleReconnect();
      }
    };
    socket.onerror = () => {
      // A close follows; the reconnect is decided there.
    };
  }

  private apply(actions: PusherAction[]): void {
    for (const action of actions) {
      switch (action.kind) {
        case 'connected':
          this.socketId = action.socketId;
          this.activityMs = action.activityTimeoutMs;
          this.attempt = 0;
          this.bumpIdle();
          void this.subscribeAll();
          break;
        case 'send':
          this.sendRaw(action.message);
          break;
        case 'subscribed':
          if (this.wanted.has(action.channel)) {
            this.setLive(true);
          }
          break;
        case 'changed':
          this.options.onChanged(action.sourceId);
          break;
        case 'error':
          if (action.reconnect === 'never') {
            this.gaveUp = true;
            this.stop();
          }
          break;
      }
    }
  }

  private async subscribeAll(): Promise<void> {
    const socket = this.socket;
    const socketId = this.socketId;

    if (socket === null || socketId === null) {
      return;
    }

    for (const channel of this.wanted) {
      if (this.subscribed.has(channel)) {
        continue;
      }

      this.subscribed.add(channel);

      try {
        const auth = await this.options.auth(socketId, channel);

        if (this.socket === socket && socket.readyState === OPEN && this.wanted.has(channel)) {
          socket.send(subscribeMessage(channel, auth));
        }
      } catch {
        // No signature (signed out, no access): this channel stays quiet and polling covers it.
        this.subscribed.delete(channel);
      }
    }
  }

  private bumpIdle(): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.pongTimer);
    this.idleTimer = setTimeout(() => {
      this.sendRaw(PING_MESSAGE);
      // No answer within 30 s: the connection is dead even if the socket doesn't know yet.
      this.pongTimer = setTimeout(() => this.socket?.close(), 30_000);
    }, this.activityMs);
  }

  private sendRaw(message: string): void {
    if (this.socket !== null && this.socket.readyState === OPEN) {
      this.socket.send(message);
    }
  }

  private scheduleReconnect(delay?: number): void {
    if (this.stopped) {
      return;
    }

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay ?? reconnectDelay(this.attempt++));
  }

  private closeSocket(): void {
    clearTimeout(this.idleTimer);
    clearTimeout(this.pongTimer);
    const socket = this.socket;
    this.socket = null;
    this.socketId = null;
    this.subscribed.clear();
    this.setLive(false);

    if (socket !== null) {
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;

      try {
        socket.close();
      } catch {
        // Already closed.
      }
    }
  }

  private setLive(live: boolean): void {
    if (this.live !== live) {
      this.live = live;
      this.options.onState(live);
    }
  }
}

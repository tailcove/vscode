/**
 * The Tailcove HTTP API, as far as the extension needs it. No `vscode` import here: the fetch function is passed in,
 * so the whole client runs under plain Node in the tests.
 */

import { randomUUID } from 'node:crypto';

export type HttpMethod = 'GET' | 'POST';

export type FetchLike = (url: string, init: RequestInitLike) => Promise<ResponseLike>;

export interface RequestInitLike {
  method: HttpMethod;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface ResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export interface SignedInAccount {
  token: string;
  abilities: string[];
  team: { id: string; name: string } | null;
  user: { id: string; name: string } | null;
}

/** What one poll of `/cli/token` said. */
export type TokenPoll =
  | { kind: 'pending' }
  | { kind: 'slowDown'; interval: number | null }
  | { kind: 'denied' }
  | { kind: 'expired' }
  | { kind: 'approved'; account: SignedInAccount }
  | { kind: 'failed'; message: string };

export interface Source {
  id: string;
  name: string;
  platform: string | null;
  environment: string | null;
  /** `owner/name` in lower case, from the source's GitHub repository or code-link template; null when it has neither. */
  repository: string | null;
}

export interface HotspotIssue {
  id: string;
  title: string;
  occurrences: number;
  lastSeen: string;
  url: string;
}

export interface Hotspot {
  path: string;
  /** 1-based, as the server sends it; null when the issue's file is known but not its line. */
  line: number | null;
  occurrences: number;
  lastSeen: string;
  issues: HotspotIssue[];
  /** The commit that was deployed when the line last failed; null when Tailcove doesn't know it. */
  commit: string | null;
}

export interface HotspotsResult {
  hotspots: Hotspot[];
  sourceId: string;
  days: number;
  from: string | null;
  to: string | null;
  truncated: boolean;
  /** Open issues the server couldn't place in the repository, with a few of their raw paths. */
  unmatched: { count: number; examples: string[] };
  /** The page where the source's path prefixes are set, when the server says. */
  codeLinksUrl: string | null;
}

export interface IssueEvent {
  ts: string;
  level: string;
  message: string;
  host: string;
}

export interface StackFrame {
  function: string | null;
  /** Repository-relative, when Tailcove could place the frame. */
  path: string | null;
  /** As the runtime reported it. */
  file: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
}

export interface IssueDetail {
  id: string;
  title: string;
  status: string;
  occurrencesCount: number;
  firstSeen: string;
  lastSeen: string;
  url: string;
  culprit: { path: string; line: number | null } | null;
  latest: IssueEvent | null;
  stack: StackFrame[];
  recent: IssueEvent[];
  canWrite: boolean;
}

export type IgnoreMode = 'forever' | 'day' | 'events';

export interface RealtimeConfig {
  enabled: boolean;
  key: string;
  host: string;
  port: number;
  scheme: 'https' | 'http';
}

export type ApiErrorKind = 'unauthorized' | 'forbidden' | 'notFound' | 'rateLimited' | 'network' | 'server' | 'badResponse';

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status: number | null = null,
    /** For `rateLimited`: how long the server asked us to wait, in milliseconds. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  userAgent: string;
  fetch: FetchLike;
  /** For `Retry-After` given as an HTTP date. */
  now?: () => number;
}

const MAX_SOURCE_PAGES = 50;

export class TailcoveApi {
  private readonly baseUrl: string;

  constructor(private readonly options: ApiClientOptions) {
    this.baseUrl = normalizeApiUrl(options.baseUrl);
  }

  /** `access: 'write'` asks for a token that may also resolve and ignore issues, when the person's role allows it. */
  async startDeviceLogin(deviceName: string, signal?: AbortSignal, access?: 'write'): Promise<DeviceCode> {
    const request: Record<string, string> = { device_name: deviceName, purpose: 'editor' };

    if (access === 'write') {
      request['access'] = 'write';
    }

    const response = await this.send('POST', '/cli/device', null, request, signal);
    const body = await readJson(response);

    if (response.status !== 200) {
      throw new ApiError('server', describeOAuthError(body) ?? `Tailcove answered ${response.status} when asked for a sign-in code.`, response.status);
    }

    const deviceCode = stringField(body, 'device_code');
    const userCode = stringField(body, 'user_code');
    const verificationUri = stringField(body, 'verification_uri');

    if (deviceCode === null || userCode === null || verificationUri === null) {
      throw new ApiError('badResponse', 'Tailcove sent a sign-in code the extension could not read.', response.status);
    }

    return {
      deviceCode,
      userCode,
      verificationUri,
      verificationUriComplete: stringField(body, 'verification_uri_complete') ?? verificationUri,
      expiresIn: positiveNumberField(body, 'expires_in') ?? 600,
      interval: positiveNumberField(body, 'interval') ?? 5,
    };
  }

  async pollToken(deviceCode: string, signal?: AbortSignal): Promise<TokenPoll> {
    const response = await this.send('POST', '/cli/token', null, { device_code: deviceCode }, signal);
    const body = await readJson(response);

    if (response.status === 200) {
      const token = stringField(body, 'token');

      if (token === null) {
        return { kind: 'failed', message: 'Tailcove approved the sign-in but sent no token.' };
      }

      return {
        kind: 'approved',
        account: {
          token,
          abilities: stringArrayField(body, 'abilities'),
          team: namedField(body, 'team'),
          user: namedField(body, 'user'),
        },
      };
    }

    // A throttled poll answers 429 with the same `slow_down` body as a 400.
    switch (stringField(body, 'error')) {
      case 'authorization_pending':
        return { kind: 'pending' };
      case 'slow_down':
        return { kind: 'slowDown', interval: positiveNumberField(body, 'interval') };
      case 'access_denied':
        return { kind: 'denied' };
      case 'expired_token':
        return { kind: 'expired' };
      default:
        if (response.status === 429) {
          return { kind: 'slowDown', interval: null };
        }

        return { kind: 'failed', message: describeOAuthError(body) ?? `Tailcove answered ${response.status} while waiting for the sign-in.` };
    }
  }

  /** Every source the token can see, following `links.next` when the answer is paginated. */
  async listSources(token: string, signal?: AbortSignal): Promise<Source[]> {
    const sources: Source[] = [];
    let url: string | null = this.baseUrl + '/sources';

    for (let page = 0; url !== null && page < MAX_SOURCE_PAGES; page++) {
      const response = await this.sendUrl('GET', url, token, null, signal);
      const body = await this.readOk(response);
      const data = isRecord(body) ? body['data'] : undefined;

      if (!Array.isArray(data)) {
        throw new ApiError('badResponse', 'Tailcove sent a list of sources the extension could not read.', response.status);
      }

      for (const item of data) {
        const id = stringField(item, 'id');

        if (id !== null) {
          const repository = stringField(item, 'repository');
          sources.push({
            id,
            name: stringField(item, 'name') ?? id,
            platform: stringField(item, 'platform'),
            environment: stringField(item, 'environment'),
            repository: repository === null ? null : repository.toLowerCase(),
          });
        }
      }

      url = this.nextPage(body);
    }

    return sources;
  }

  async codeHotspots(token: string, sourceId: string, days: number, path?: string, signal?: AbortSignal): Promise<HotspotsResult> {
    const query = new URLSearchParams({ days: String(clampDays(days)) });

    if (path !== undefined) {
      query.set('path', path);
    }

    const response = await this.send('GET', `/sources/${encodeURIComponent(sourceId)}/code-hotspots?${query.toString()}`, token, null, signal);
    const body = await this.readOk(response);

    return parseHotspots(body, sourceId, clampDays(days));
  }

  async issueDetail(token: string, sourceId: string, issueId: string, signal?: AbortSignal): Promise<IssueDetail> {
    const response = await this.send('GET', `/sources/${encodeURIComponent(sourceId)}/issues/${encodeURIComponent(issueId)}`, token, null, signal);

    return parseIssueDetail(await this.readOk(response));
  }

  /** Resolves, reopens or ignores an issue. Needs a token with `issues:write`; answers the issue's new status. */
  async changeIssue(token: string, sourceId: string, issueId: string, action: 'resolve' | 'reopen' | 'ignore', ignore?: { mode: IgnoreMode; events?: number }): Promise<string> {
    const body = action === 'ignore' ? { mode: ignore?.mode ?? 'forever', ...(ignore?.events !== undefined ? { events: ignore.events } : {}) } : {};
    const response = await this.send(
      'POST',
      `/sources/${encodeURIComponent(sourceId)}/issues/${encodeURIComponent(issueId)}/${action}`,
      token,
      body,
      undefined,
      { 'Idempotency-Key': randomUUID() },
    );
    const answer = await this.readOk(response);
    const data = isRecord(answer) ? answer['data'] : undefined;

    return stringField(data, 'status') ?? (action === 'resolve' ? 'resolved' : action === 'reopen' ? 'open' : 'ignored');
  }

  /** Where the server's WebSocket is, or null when it has none (an older server answers 404). */
  async realtimeConfig(token: string, signal?: AbortSignal): Promise<RealtimeConfig | null> {
    const response = await this.send('GET', '/realtime', token, null, signal);

    if (response.status === 404) {
      return null;
    }

    return parseRealtimeConfig(await this.readOk(response));
  }

  /** The signature that lets this socket join a private channel. */
  async realtimeAuth(token: string, socketId: string, channel: string, signal?: AbortSignal): Promise<string> {
    const query = new URLSearchParams({ socket_id: socketId, channel_name: channel });
    const response = await this.send('GET', `/realtime/auth?${query.toString()}`, token, null, signal);
    const auth = stringField(await this.readOk(response), 'auth');

    if (auth === null) {
      throw new ApiError('badResponse', 'Tailcove sent no channel signature.', response.status);
    }

    return auth;
  }

  private nextPage(body: unknown): string | null {
    const links = isRecord(body) ? body['links'] : undefined;
    const next = stringField(links, 'next');

    if (next === null) {
      return null;
    }

    // The token goes with every request, so only ever follow a link back to the same server.
    try {
      const resolved = new URL(next, this.baseUrl + '/');

      return resolved.origin === new URL(this.baseUrl).origin ? resolved.toString() : null;
    } catch {
      return null;
    }
  }

  private send(method: HttpMethod, path: string, token: string | null, json: unknown, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<ResponseLike> {
    return this.sendUrl(method, this.baseUrl + path, token, json, signal, extraHeaders);
  }

  private async sendUrl(method: HttpMethod, url: string, token: string | null, json: unknown, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<ResponseLike> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'User-Agent': this.options.userAgent,
      ...extraHeaders,
    };

    if (token !== null) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    const init: RequestInitLike = { method, headers };

    if (json !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json);
    }

    if (signal !== undefined) {
      init.signal = signal;
    }

    try {
      return await this.options.fetch(url, init);
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }

      throw new ApiError('network', `Couldn't reach Tailcove: ${errorMessage(error)}`);
    }
  }

  /** Reads a JSON body, turning any status other than 2xx into an ApiError. */
  private async readOk(response: ResponseLike): Promise<unknown> {
    if (response.status >= 200 && response.status < 300) {
      const body = await readJson(response);

      if (body === undefined) {
        throw new ApiError('badResponse', 'Tailcove sent an answer that is not JSON.', response.status);
      }

      return body;
    }

    const body = await readJson(response);
    const detail = describeApiError(body);

    switch (response.status) {
      case 401:
        throw new ApiError('unauthorized', 'Your Tailcove sign-in is no longer valid.', 401);
      case 403:
        throw new ApiError('forbidden', detail ?? "Your Tailcove token isn't allowed to do that.", 403);
      case 404:
        throw new ApiError('notFound', detail ?? "That source doesn't exist or you can't see it.", 404);
      case 429:
        throw new ApiError('rateLimited', 'Tailcove asked us to slow down.', 429, parseRetryAfter(response.headers.get('retry-after'), this.options.now?.() ?? Date.now()));
      default:
        throw new ApiError('server', detail ?? `Tailcove answered ${response.status}.`, response.status);
    }
  }
}

export function normalizeApiUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');

  return trimmed === '' ? 'https://tailcove.dev/api/v1' : trimmed;
}

export function clampDays(days: number): number {
  if (!Number.isFinite(days)) {
    return 7;
  }

  return Math.min(30, Math.max(1, Math.round(days)));
}

/** `Retry-After` in seconds or as an HTTP date, in milliseconds; null when absent or unreadable. */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null || value.trim() === '') {
    return null;
  }

  const trimmed = value.trim();

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  const date = Date.parse(trimmed);

  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export function parseHotspots(body: unknown, fallbackSourceId: string, fallbackDays: number): HotspotsResult {
  const data = isRecord(body) ? body['data'] : undefined;

  if (!Array.isArray(data)) {
    throw new ApiError('badResponse', 'Tailcove sent hotspots the extension could not read.');
  }

  const hotspots: Hotspot[] = [];

  for (const item of data) {
    const path = stringField(item, 'path');

    if (path === null || !isRecord(item)) {
      continue;
    }

    const rawLine = item['line'];
    const line = typeof rawLine === 'number' && Number.isInteger(rawLine) && rawLine >= 1 ? rawLine : null;
    const rawIssues = item['issues'];
    const issues: HotspotIssue[] = [];

    if (Array.isArray(rawIssues)) {
      for (const issue of rawIssues) {
        const id = stringField(issue, 'id');
        const url = stringField(issue, 'url');

        if (id !== null && url !== null) {
          issues.push({
            id,
            title: stringField(issue, 'title') ?? 'Untitled issue',
            occurrences: nonNegativeNumberField(issue, 'occurrences') ?? 0,
            lastSeen: stringField(issue, 'last_seen') ?? '',
            url,
          });
        }
      }
    }

    hotspots.push({
      path: path.replace(/\\/g, '/').replace(/^\.?\//, ''),
      line,
      occurrences: nonNegativeNumberField(item, 'occurrences') ?? issues.reduce((sum, issue) => sum + issue.occurrences, 0),
      lastSeen: stringField(item, 'last_seen') ?? '',
      issues,
      commit: commitField(item, 'commit'),
    });
  }

  const meta = isRecord(body) ? body['meta'] : undefined;

  return {
    hotspots,
    sourceId: stringField(meta, 'source_id') ?? fallbackSourceId,
    days: positiveNumberField(meta, 'days') ?? fallbackDays,
    from: stringField(meta, 'from'),
    to: stringField(meta, 'to'),
    truncated: isRecord(meta) && meta['truncated'] === true,
    unmatched: parseUnmatched(isRecord(meta) ? meta['unmatched'] : undefined),
    codeLinksUrl: stringField(meta, 'code_links_url'),
  };
}

function parseUnmatched(value: unknown): { count: number; examples: string[] } {
  return {
    count: nonNegativeNumberField(value, 'count') ?? 0,
    examples: stringArrayField(value, 'examples').slice(0, 3),
  };
}

/** A git object name: 7 to 64 hex characters. Anything else is ignored rather than handed to git. */
function commitField(value: unknown, key: string): string | null {
  const field = stringField(value, key);

  return field !== null && /^[0-9a-f]{7,64}$/i.test(field) ? field.toLowerCase() : null;
}

export function parseIssueDetail(body: unknown): IssueDetail {
  const data = isRecord(body) ? body['data'] : undefined;
  const id = stringField(data, 'id');
  const url = stringField(data, 'url');

  if (!isRecord(data) || id === null || url === null) {
    throw new ApiError('badResponse', 'Tailcove sent an issue the extension could not read.');
  }

  const culprit = data['culprit'];
  const culpritPath = stringField(culprit, 'path');

  return {
    id,
    title: stringField(data, 'title') ?? 'Untitled issue',
    status: stringField(data, 'status') ?? 'open',
    occurrencesCount: nonNegativeNumberField(data, 'occurrences_count') ?? 0,
    firstSeen: stringField(data, 'first_seen') ?? '',
    lastSeen: stringField(data, 'last_seen') ?? '',
    url,
    culprit: culpritPath === null ? null : { path: culpritPath, line: lineField(culprit, 'line') },
    latest: parseEvent(data['latest']),
    stack: Array.isArray(data['stack']) ? data['stack'].filter(isRecord).map(parseFrame) : [],
    recent: Array.isArray(data['recent']) ? data['recent'].map(parseEvent).filter((event): event is IssueEvent => event !== null).slice(0, 20) : [],
    canWrite: data['can_write'] === true,
  };
}

function parseEvent(value: unknown): IssueEvent | null {
  if (!isRecord(value)) {
    return null;
  }

  return {
    ts: stringField(value, 'ts') ?? '',
    level: stringField(value, 'level') ?? '',
    message: typeof value['message'] === 'string' ? value['message'] : '',
    host: stringField(value, 'host') ?? '',
  };
}

function parseFrame(value: Record<string, unknown>): StackFrame {
  const path = stringField(value, 'path');

  return {
    function: stringField(value, 'function'),
    path: path === null ? null : path.replace(/\\/g, '/').replace(/^\.?\//, ''),
    file: stringField(value, 'file'),
    line: lineField(value, 'line'),
    column: lineField(value, 'column'),
    inApp: value['in_app'] === true,
  };
}

export function parseRealtimeConfig(body: unknown): RealtimeConfig | null {
  const data = isRecord(body) ? body['data'] : undefined;
  const key = stringField(data, 'key');
  const host = stringField(data, 'host');
  const port = positiveNumberField(data, 'port');
  const scheme = stringField(data, 'scheme');

  if (!isRecord(data) || data['enabled'] !== true || key === null || host === null) {
    return null;
  }

  return { enabled: true, key, host, port: port ?? (scheme === 'http' ? 80 : 443), scheme: scheme === 'http' ? 'http' : 'https' };
}

function lineField(value: unknown, key: string): number | null {
  const field = isRecord(value) ? value[key] : undefined;

  return typeof field === 'number' && Number.isInteger(field) && field >= 1 ? field : null;
}


async function readJson(response: ResponseLike): Promise<unknown> {
  try {
    const text = await response.text();

    return text === '' ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

function describeOAuthError(body: unknown): string | null {
  return stringField(body, 'error_description') ?? stringField(body, 'message');
}

function describeApiError(body: unknown): string | null {
  const error = isRecord(body) ? body['error'] : undefined;

  return stringField(body, 'message') ?? stringField(error, 'message') ?? (typeof error === 'string' ? error : null);
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;

    return cause instanceof Error && cause.message !== '' ? `${error.message} (${cause.message})` : error.message;
  }

  return String(error);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringField(value: unknown, key: string): string | null {
  if (!isRecord(value)) {
    return null;
  }

  const field = value[key];

  return typeof field === 'string' && field !== '' ? field : null;
}

function positiveNumberField(value: unknown, key: string): number | null {
  const field = isRecord(value) ? value[key] : undefined;

  return typeof field === 'number' && Number.isFinite(field) && field > 0 ? field : null;
}

function nonNegativeNumberField(value: unknown, key: string): number | null {
  const field = isRecord(value) ? value[key] : undefined;

  return typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : null;
}

function stringArrayField(value: unknown, key: string): string[] {
  const field = isRecord(value) ? value[key] : undefined;

  return Array.isArray(field) ? field.filter((item): item is string => typeof item === 'string') : [];
}

function namedField(value: unknown, key: string): { id: string; name: string } | null {
  const field = isRecord(value) ? value[key] : undefined;
  const id = stringField(field, 'id');

  return id === null ? null : { id, name: stringField(field, 'name') ?? id };
}

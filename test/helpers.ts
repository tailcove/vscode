import type { FetchLike, RequestInitLike, ResponseLike } from '../src/api';

export interface RecordedRequest {
  url: string;
  init: RequestInitLike;
}

export interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A fetch that answers from a queue (or a function) and records what it was asked. */
export function fakeFetch(replies: Array<FakeReply | Error> | ((request: RecordedRequest) => FakeReply | Error)): {
  fetch: FetchLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetch: FetchLike = async (url, init) => {
    const request = { url, init };
    requests.push(request);
    const reply = typeof replies === 'function' ? replies(request) : replies.shift();

    if (reply === undefined) {
      throw new Error(`No fake reply left for ${init.method} ${url}`);
    }

    if (reply instanceof Error) {
      throw reply;
    }

    return response(reply);
  };

  return { fetch, requests };
}

export function response(reply: FakeReply): ResponseLike {
  const headers = new Map(Object.entries(reply.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));

  return {
    status: reply.status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    text: async () => (reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
  };
}

export const hotspotsBody = {
  data: [
    {
      path: 'app/Jobs/ChargeCard.php',
      line: 42,
      occurrences: 214,
      last_seen: '2026-11-30T10:00:00.000Z',
      issues: [
        {
          id: 'iss_01',
          title: 'CardDeclined: insufficient funds',
          occurrences: 200,
          last_seen: '2026-11-30T10:00:00.000Z',
          url: 'https://tailcove.dev/sources/src_01/issues/iss_01',
        },
        {
          id: 'iss_02',
          title: 'CardDeclined: expired card',
          occurrences: 14,
          last_seen: '2026-11-29T10:00:00.000Z',
          url: 'https://tailcove.dev/sources/src_01/issues/iss_02',
        },
      ],
    },
    {
      path: 'app/Jobs/ChargeCard.php',
      line: null,
      occurrences: 3,
      last_seen: '2026-11-28T10:00:00.000Z',
      issues: [
        {
          id: 'iss_03',
          title: 'TimeoutException',
          occurrences: 3,
          last_seen: '2026-11-28T10:00:00.000Z',
          url: 'https://tailcove.dev/sources/src_01/issues/iss_03',
        },
      ],
    },
    {
      path: 'app/Http/Controllers/CheckoutController.php',
      line: 88,
      occurrences: 5,
      last_seen: '2026-11-30T09:00:00.000Z',
      issues: [
        {
          id: 'iss_04',
          title: 'Undefined index: cart',
          occurrences: 5,
          last_seen: '2026-11-30T09:00:00.000Z',
          url: 'https://tailcove.dev/sources/src_01/issues/iss_04',
        },
      ],
    },
  ],
  meta: { source_id: 'src_01', days: 7, from: '2026-11-23T12:00:00.000Z', to: '2026-11-30T12:00:00.000Z', truncated: false },
};

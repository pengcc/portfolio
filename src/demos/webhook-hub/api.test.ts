import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  eventsPath,
  failureOf,
  fetchEventsPage,
  fetchStats,
  parseRetryAfter,
} from './api';

const BASE = 'https://api.example.test';

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

const eventBody = {
  id: '5',
  source: 'shopify',
  event_id: 'e5',
  correlation_id: null,
  topic: 'orders/create',
  shop: 'demo.myshopify.com',
  status: 'dead',
  attempts: 1,
  received_at: '2026-12-07T10:00:00.000Z',
  next_attempt_at: '2026-12-07T10:00:00.000Z',
  processed_at: null,
  has_error: true,
};

async function failureFrom(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return failureOf(error);
  }
  throw new Error('expected a failure');
}

describe('request building', () => {
  it('sends only the filters and cursor that are set, with an explicit limit', () => {
    expect(eventsPath({ status: '', topic: '' }, null)).toBe('/events?limit=20');
    expect(eventsPath({ status: 'dead', topic: 'orders/create' }, '25')).toBe(
      '/events?status=dead&topic=orders%2Fcreate&limit=20&cursor=25',
    );
  });

  it('parses Retry-After as seconds or as an HTTP date', () => {
    expect(parseRetryAfter('30')).toBe(30);
    expect(parseRetryAfter(' 7 ')).toBe(7);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('soon')).toBeUndefined();
    const now = Date.parse('2026-12-07T10:00:00Z');
    expect(parseRetryAfter('Mon, 07 Dec 2026 10:00:20 GMT', now)).toBe(20);
    expect(parseRetryAfter('Mon, 07 Dec 2026 09:00:00 GMT', now)).toBe(0);
  });
});

describe('fetching', () => {
  it('requests the events URL as a plain credential-free GET and parses the page', async () => {
    const fetchFn = vi.fn(async () => json({ items: [eventBody], next_cursor: '4' }));
    const page = await fetchEventsPage({ status: 'dead', topic: '' }, null, {
      fetchFn: fetchFn as unknown as typeof fetch,
      baseUrl: BASE,
    });
    expect(page.next_cursor).toBe('4');
    expect(page.items[0].correlation_id).toBeNull();
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/events?status=dead&limit=20`);
    expect(init.credentials).toBe('omit');
    expect(init.method).toBeUndefined();
    expect(Object.keys(init.headers as Record<string, string>)).toEqual(['Accept']);
  });

  it('fetches stats', async () => {
    const body = {
      total: 2,
      by_status: { pending: 0, processing: 0, done: 1, failed: 0, dead: 1 },
    };
    const stats = await fetchStats({
      fetchFn: (async () => json(body)) as typeof fetch,
      baseUrl: BASE,
    });
    expect(stats.total).toBe(2);
  });

  it('maps 429 with a readable Retry-After', async () => {
    const response = new Response('{}', { status: 429, headers: { 'Retry-After': '12' } });
    expect(
      await failureFrom(
        fetchStats({ fetchFn: (async () => response) as typeof fetch, baseUrl: BASE }),
      ),
    ).toEqual({ kind: 'rate-limited', status: 429, retryAfterSeconds: 12 });
  });

  it('maps 429 without Retry-After (hidden by CORS) to an unknown delay', async () => {
    const failure = await failureFrom(
      fetchStats({
        fetchFn: (async () => new Response('{}', { status: 429 })) as typeof fetch,
        baseUrl: BASE,
      }),
    );
    expect(failure.kind).toBe('rate-limited');
    expect(failure.retryAfterSeconds).toBeUndefined();
  });

  it('maps 400 and other statuses', async () => {
    const respond = (status: number) => ({
      fetchFn: (async () => new Response('{}', { status })) as typeof fetch,
      baseUrl: BASE,
    });
    expect(await failureFrom(fetchStats(respond(400)))).toEqual({
      kind: 'bad-request',
      status: 400,
    });
    expect(await failureFrom(fetchStats(respond(502)))).toEqual({ kind: 'http', status: 502 });
  });

  it('maps a rejected fetch (offline, CORS block) to a network failure', async () => {
    const fetchFn = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    expect(await failureFrom(fetchStats({ fetchFn, baseUrl: BASE }))).toEqual({ kind: 'network' });
  });

  it('maps invalid JSON and wrong shapes to an invalid failure', async () => {
    const notJson = (async () => new Response('<html>', { status: 200 })) as typeof fetch;
    expect(await failureFrom(fetchStats({ fetchFn: notJson, baseUrl: BASE }))).toMatchObject({
      kind: 'invalid',
    });
    const wrongShape = (async () => json({ total: 'many' })) as typeof fetch;
    expect(await failureFrom(fetchStats({ fetchFn: wrongShape, baseUrl: BASE }))).toEqual({
      kind: 'invalid',
    });
    const badPage = (async () => json({ items: [{ id: 1 }], next_cursor: null })) as typeof fetch;
    expect(
      await failureFrom(
        fetchEventsPage({ status: '', topic: '' }, null, { fetchFn: badPage, baseUrl: BASE }),
      ),
    ).toEqual({ kind: 'invalid' });
  });

  it('times out a request that never answers', async () => {
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;
    expect(await failureFrom(fetchStats({ fetchFn, baseUrl: BASE, timeoutMs: 20 }))).toEqual({
      kind: 'timeout',
    });
  });

  it('aborts when the caller aborts, reported as a network failure', async () => {
    const controller = new AbortController();
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      })) as unknown as typeof fetch;
    const pending = failureFrom(
      fetchStats({ fetchFn, baseUrl: BASE, signal: controller.signal, timeoutMs: 5000 }),
    );
    controller.abort();
    expect(await pending).toEqual({ kind: 'network' });
  });

  it('treats unknown errors as network failures', () => {
    expect(failureOf(new Error('x'))).toEqual({ kind: 'network' });
  });
});

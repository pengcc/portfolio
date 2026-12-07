import {
  type EventsPage,
  type Failure,
  type Filters,
  parseEventsPage,
  parseStats,
  type Stats,
} from './model';

const DEFAULT_API_BASE = 'https://lab-2026.duckdns.org';

// Public, read-only, unauthenticated API. `VITE_WEBHOOK_HUB_API` only exists to point a local
// dev server at another instance; it is not a secret and is not required.
export const API_BASE: string = (
  (import.meta.env.VITE_WEBHOOK_HUB_API as string | undefined) || DEFAULT_API_BASE
).replace(/\/+$/, '');

export const PAGE_SIZE = 20;
const REQUEST_TIMEOUT_MS = 10_000;

export class ApiError extends Error {
  readonly failure: Failure;

  constructor(failure: Failure) {
    super(`webhook-hub request failed: ${failure.kind}`);
    this.name = 'ApiError';
    this.failure = failure;
  }
}

export interface RequestOptions {
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

/** Retry-After as seconds. Accepts a delay in seconds or an HTTP date; undefined if unreadable. */
export function parseRetryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.ceil((date - now) / 1000));
}

export function eventsPath(filters: Filters, cursor: string | null, limit = PAGE_SIZE): string {
  const params = new URLSearchParams();
  if (filters.status) params.set('status', filters.status);
  if (filters.topic) params.set('topic', filters.topic);
  params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  return `/events?${params.toString()}`;
}

async function getJson(path: string, options: RequestOptions): Promise<unknown> {
  const { signal, fetchFn = fetch, baseUrl = API_BASE, timeoutMs = REQUEST_TIMEOUT_MS } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    let response: Response;
    try {
      // A plain GET with no custom headers: no CORS preflight, no credentials.
      response = await fetchFn(`${baseUrl}${path}`, {
        signal: controller.signal,
        credentials: 'omit',
        headers: { Accept: 'application/json' },
      });
    } catch {
      throw new ApiError({ kind: timedOut ? 'timeout' : 'network' });
    }

    if (response.status === 429) {
      // Cross-origin scripts can only read Retry-After if the server exposes it.
      const retryAfterSeconds = parseRetryAfter(response.headers.get('Retry-After'));
      throw new ApiError({ kind: 'rate-limited', status: 429, retryAfterSeconds });
    }
    if (response.status === 400) throw new ApiError({ kind: 'bad-request', status: 400 });
    if (!response.ok) throw new ApiError({ kind: 'http', status: response.status });

    try {
      return await response.json();
    } catch {
      throw new ApiError({ kind: timedOut ? 'timeout' : 'invalid', status: response.status });
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

export async function fetchEventsPage(
  filters: Filters,
  cursor: string | null,
  options: RequestOptions = {},
): Promise<EventsPage> {
  const page = parseEventsPage(await getJson(eventsPath(filters, cursor), options));
  if (!page) throw new ApiError({ kind: 'invalid' });
  return page;
}

export async function fetchStats(options: RequestOptions = {}): Promise<Stats> {
  const stats = parseStats(await getJson('/stats', options));
  if (!stats) throw new ApiError({ kind: 'invalid' });
  return stats;
}

export function failureOf(error: unknown): Failure {
  return error instanceof ApiError ? error.failure : { kind: 'network' };
}

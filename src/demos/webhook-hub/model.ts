// Pure data model for the read-only webhook-hub dashboard: API types, runtime
// validation, derived values and the state machine that decides what to show.

export const STATUSES = ['pending', 'processing', 'done', 'failed', 'dead'] as const;
export type EventStatus = (typeof STATUSES)[number];

export interface WebhookEvent {
  id: string;
  source: string;
  event_id: string;
  correlation_id: string | null;
  topic: string;
  shop: string;
  status: EventStatus;
  attempts: number;
  received_at: string;
  next_attempt_at: string | null;
  processed_at: string | null;
  has_error: boolean;
}

export interface EventsPage {
  items: WebhookEvent[];
  next_cursor: string | null;
}

export interface Stats {
  total: number;
  by_status: Record<EventStatus, number>;
}

export interface Snapshot {
  capturedAt: string;
  stats: Stats;
  events: WebhookEvent[];
}

/** `''` means "no filter" so it maps directly onto a `<select>` value. */
export interface Filters {
  status: EventStatus | '';
  topic: string;
}

export const NO_FILTERS: Filters = { status: '', topic: '' };

// --- Validation -----------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStatus(value: unknown): value is EventStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function parseEvent(value: unknown): WebhookEvent | null {
  if (!isRecord(value)) return null;
  const v = value;
  if (
    typeof v.id !== 'string' ||
    typeof v.source !== 'string' ||
    typeof v.event_id !== 'string' ||
    !isNullableString(v.correlation_id) ||
    typeof v.topic !== 'string' ||
    typeof v.shop !== 'string' ||
    !isStatus(v.status) ||
    !isCount(v.attempts) ||
    typeof v.received_at !== 'string' ||
    !isNullableString(v.next_attempt_at) ||
    !isNullableString(v.processed_at) ||
    typeof v.has_error !== 'boolean'
  ) {
    return null;
  }
  return {
    id: v.id,
    source: v.source,
    event_id: v.event_id,
    correlation_id: v.correlation_id,
    topic: v.topic,
    shop: v.shop,
    status: v.status,
    attempts: v.attempts,
    received_at: v.received_at,
    next_attempt_at: v.next_attempt_at,
    processed_at: v.processed_at,
    has_error: v.has_error,
  };
}

/** Returns null when the body is not a well-formed page; one bad item rejects the page. */
export function parseEventsPage(value: unknown): EventsPage | null {
  if (!isRecord(value) || !Array.isArray(value.items) || !isNullableString(value.next_cursor)) {
    return null;
  }
  const items: WebhookEvent[] = [];
  for (const raw of value.items) {
    const event = parseEvent(raw);
    if (!event) return null;
    items.push(event);
  }
  return { items, next_cursor: value.next_cursor };
}

export function parseStats(value: unknown): Stats | null {
  if (!isRecord(value) || !isCount(value.total) || !isRecord(value.by_status)) return null;
  const by_status = {} as Record<EventStatus, number>;
  for (const status of STATUSES) {
    const count = value.by_status[status];
    if (!isCount(count)) return null;
    by_status[status] = count;
  }
  return { total: value.total, by_status };
}

// --- Derived values -------------------------------------------------------

/** Milliseconds between receipt and processing; null while unprocessed or on bad timestamps. */
export function processingMs(
  event: Pick<WebhookEvent, 'received_at' | 'processed_at'>,
): number | null {
  if (!event.processed_at) return null;
  const diff = Date.parse(event.processed_at) - Date.parse(event.received_at);
  return Number.isFinite(diff) && diff >= 0 ? diff : null;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export interface LatencySummary {
  count: number;
  medianMs: number;
  maxMs: number;
}

/** Summarises processing time of the loaded events that have finished processing. */
export function summarizeLatency(events: readonly WebhookEvent[]): LatencySummary | null {
  const values = events
    .map(processingMs)
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const mid = Math.floor(values.length / 2);
  const medianMs =
    values.length % 2 === 1 ? values[mid] : Math.round((values[mid - 1] + values[mid]) / 2);
  return { count: values.length, medianMs, maxMs: values[values.length - 1] };
}

export function formatAgo(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  return `${Math.floor(minutes / 60)} h ago`;
}

/** Applies the server's `status` / exact-match `topic` filters to a local list. */
export function filterEvents(events: readonly WebhookEvent[], filters: Filters): WebhookEvent[] {
  return events.filter(
    (event) =>
      (filters.status === '' || event.status === filters.status) &&
      (filters.topic === '' || event.topic === filters.topic),
  );
}

/** Appends a page, keeping order and dropping events whose id is already present. */
export function appendUnique(
  existing: readonly WebhookEvent[],
  incoming: readonly WebhookEvent[],
): WebhookEvent[] {
  const seen = new Set(existing.map((event) => event.id));
  const merged = [...existing];
  for (const event of incoming) {
    if (!seen.has(event.id)) {
      seen.add(event.id);
      merged.push(event);
    }
  }
  return merged;
}

function mergeTopics(known: readonly string[], events: readonly WebhookEvent[]): string[] {
  const topics = new Set(known);
  for (const event of events) topics.add(event.topic);
  return [...topics].sort();
}

// --- Failures -------------------------------------------------------------

export type FailureKind =
  | 'network'
  | 'timeout'
  | 'rate-limited'
  | 'bad-request'
  | 'http'
  | 'invalid';

export interface Failure {
  kind: FailureKind;
  status?: number;
  retryAfterSeconds?: number;
}

/** Used when a 429 carries no readable Retry-After (cross-origin JS cannot see it by default). */
export const DEFAULT_RETRY_SECONDS = 60;

export function describeFailure(failure: Failure): string {
  switch (failure.kind) {
    case 'network':
      return 'The live API could not be reached (offline, server down, or blocked by browser CORS rules).';
    case 'timeout':
      return 'The live API took too long to respond.';
    case 'rate-limited':
      return `The API rate limit was hit; waiting ${failure.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS}s before trying again.`;
    case 'bad-request':
      return 'The API rejected the request (HTTP 400).';
    case 'http':
      return `The API answered with HTTP ${failure.status ?? 'error'}.`;
    case 'invalid':
      return 'The API answered with data in an unexpected shape.';
  }
}

// --- Dashboard state ------------------------------------------------------

export type Source = 'loading' | 'live' | 'snapshot';

export interface DashboardState {
  filters: Filters;
  source: Source;
  /** True once the first page for the current filters came from the live API. */
  loaded: boolean;
  events: WebhookEvent[];
  nextCursor: string | null;
  stats: Stats | null;
  knownTopics: string[];
  /** Epoch ms of the last successful live refresh. */
  lastLiveAt: number | null;
  failure: Failure | null;
  moreFailure: Failure | null;
  refreshing: boolean;
  loadingMore: boolean;
  /** Responses tagged with an older generation are ignored (stale or superseded). */
  generation: number;
  /** Epoch ms before which no request should be sent (after HTTP 429). */
  retryAfter: number | null;
  lastRefreshAt: number | null;
}

export function initialState(filters: Filters = NO_FILTERS): DashboardState {
  return {
    filters,
    source: 'loading',
    loaded: false,
    events: [],
    nextCursor: null,
    stats: null,
    knownTopics: [],
    lastLiveAt: null,
    failure: null,
    moreFailure: null,
    refreshing: false,
    loadingMore: false,
    generation: 0,
    retryAfter: null,
    lastRefreshAt: null,
  };
}

export type Action =
  | { type: 'refresh-start'; generation: number; filters: Filters; now: number }
  | { type: 'refresh-ok'; generation: number; page: EventsPage; stats: Stats; now: number }
  | {
      type: 'refresh-fail';
      generation: number;
      failure: Failure;
      now: number;
      fallback: Snapshot;
    }
  | { type: 'more-start'; generation: number }
  | { type: 'more-ok'; generation: number; page: EventsPage }
  | { type: 'more-fail'; generation: number; failure: Failure; now: number };

function sameFilters(a: Filters, b: Filters): boolean {
  return a.status === b.status && a.topic === b.topic;
}

function retryDeadline(failure: Failure, now: number): number | null {
  if (failure.kind !== 'rate-limited') return null;
  return now + (failure.retryAfterSeconds ?? DEFAULT_RETRY_SECONDS) * 1000;
}

export function dashboardReducer(state: DashboardState, action: Action): DashboardState {
  switch (action.type) {
    case 'refresh-start': {
      const filtersChanged = !sameFilters(state.filters, action.filters);
      return {
        ...state,
        filters: action.filters,
        // Rows loaded for other filters would be misleading, so drop them.
        ...(filtersChanged
          ? { loaded: false, events: [], nextCursor: null, source: 'loading' as const }
          : {}),
        generation: action.generation,
        refreshing: true,
        loadingMore: false,
        moreFailure: null,
        lastRefreshAt: action.now,
      };
    }
    case 'refresh-ok': {
      if (action.generation !== state.generation) return state;
      return {
        ...state,
        source: 'live',
        loaded: true,
        events: action.page.items,
        nextCursor: action.page.next_cursor,
        stats: action.stats,
        knownTopics: mergeTopics(state.knownTopics, action.page.items),
        lastLiveAt: action.now,
        failure: null,
        moreFailure: null,
        refreshing: false,
        retryAfter: null,
      };
    }
    case 'refresh-fail': {
      if (action.generation !== state.generation) return state;
      const retryAfter = retryDeadline(action.failure, action.now);
      const base = {
        ...state,
        failure: action.failure,
        refreshing: false,
        retryAfter: retryAfter ?? state.retryAfter,
      };
      // Keep showing data that already came from the live API for these filters.
      if (state.loaded) return base;
      const events = filterEvents(action.fallback.events, state.filters);
      return {
        ...base,
        source: 'snapshot',
        events,
        nextCursor: null,
        stats: action.fallback.stats,
        knownTopics: mergeTopics(state.knownTopics, action.fallback.events),
      };
    }
    case 'more-start': {
      if (action.generation !== state.generation) return state;
      if (state.loadingMore || state.refreshing || !state.nextCursor || state.source !== 'live') {
        return state;
      }
      return { ...state, loadingMore: true, moreFailure: null };
    }
    case 'more-ok': {
      if (action.generation !== state.generation) return state;
      return {
        ...state,
        events: appendUnique(state.events, action.page.items),
        nextCursor: action.page.next_cursor,
        knownTopics: mergeTopics(state.knownTopics, action.page.items),
        loadingMore: false,
      };
    }
    case 'more-fail': {
      if (action.generation !== state.generation) return state;
      return {
        ...state,
        loadingMore: false,
        moreFailure: action.failure,
        retryAfter: retryDeadline(action.failure, action.now) ?? state.retryAfter,
      };
    }
  }
}

// --- Request pacing -------------------------------------------------------
// The read API allows 60 requests per minute per IP, shared by every endpoint, and
// caches /stats for 5 seconds. A refresh costs two requests (events page + stats).

export const AUTO_REFRESH_MS = 15_000;
export const SNAPSHOT_RETRY_MS = 60_000;
export const MANUAL_COOLDOWN_MS = 5_000;

export function isRateLimited(state: DashboardState, now: number): boolean {
  return state.retryAfter !== null && now < state.retryAfter;
}

export function canRequestMore(state: DashboardState, now: number): boolean {
  return (
    state.source === 'live' &&
    state.nextCursor !== null &&
    !state.loadingMore &&
    !state.refreshing &&
    !isRateLimited(state, now)
  );
}

export function canManualRefresh(state: DashboardState, now: number): boolean {
  if (state.refreshing || isRateLimited(state, now)) return false;
  return state.lastRefreshAt === null || now - state.lastRefreshAt >= MANUAL_COOLDOWN_MS;
}

/** Background refresh: slower while only the snapshot is available, and never while hidden. */
export function shouldAutoRefresh(state: DashboardState, now: number, hidden: boolean): boolean {
  if (hidden || state.refreshing || state.lastRefreshAt === null || isRateLimited(state, now)) {
    return false;
  }
  const interval = state.source === 'snapshot' ? SNAPSHOT_RETRY_MS : AUTO_REFRESH_MS;
  return now - state.lastRefreshAt >= interval;
}

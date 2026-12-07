import { describe, expect, it } from 'vitest';
import {
  appendUnique,
  canManualRefresh,
  canRequestMore,
  type DashboardState,
  dashboardReducer,
  describeFailure,
  type EventsPage,
  filterEvents,
  formatAgo,
  formatDuration,
  initialState,
  parseEvent,
  parseEventsPage,
  parseStats,
  processingMs,
  type Snapshot,
  type Stats,
  shouldAutoRefresh,
  summarizeLatency,
  type WebhookEvent,
} from './model';
import { snapshot } from './snapshot';

function event(overrides: Partial<WebhookEvent> = {}): WebhookEvent {
  return {
    id: '1',
    source: 'shopify',
    event_id: 'evt-1',
    correlation_id: 'corr-1',
    topic: 'orders/create',
    shop: 'demo.myshopify.com',
    status: 'done',
    attempts: 1,
    received_at: '2026-12-07T10:00:00.000Z',
    next_attempt_at: '2026-12-07T10:00:00.000Z',
    processed_at: '2026-12-07T10:00:00.700Z',
    has_error: false,
    ...overrides,
  };
}

const stats: Stats = {
  total: 3,
  by_status: { pending: 0, processing: 0, done: 2, failed: 0, dead: 1 },
};

function page(items: WebhookEvent[], next_cursor: string | null = null): EventsPage {
  return { items, next_cursor };
}

const fallback: Snapshot = {
  capturedAt: '2026-12-01T00:00:00.000Z',
  stats,
  events: [
    event({ id: '3', topic: 'orders/create', status: 'dead', processed_at: null, has_error: true }),
    event({ id: '2', topic: 'customers/create' }),
    event({ id: '1' }),
  ],
};

describe('validation', () => {
  it('accepts a well-formed event, including a null correlation id', () => {
    expect(parseEvent(event())).toEqual(event());
    expect(parseEvent(event({ correlation_id: null }))?.correlation_id).toBeNull();
  });

  it.each([
    ['unknown status', { status: 'archived' }],
    ['numeric id', { id: 7 }],
    ['negative attempts', { attempts: -1 }],
    ['fractional attempts', { attempts: 1.5 }],
    ['string has_error', { has_error: 'no' }],
    ['missing topic', { topic: undefined }],
  ])('rejects an event with %s', (_name, patch) => {
    expect(parseEvent({ ...event(), ...patch })).toBeNull();
  });

  it('rejects non-objects', () => {
    for (const value of [null, undefined, 'x', 3, []]) {
      expect(parseEvent(value)).toBeNull();
      expect(parseStats(value)).toBeNull();
      expect(parseEventsPage(value)).toBeNull();
    }
  });

  it('parses a page and rejects the whole page when one item is malformed', () => {
    expect(parseEventsPage({ items: [event()], next_cursor: '5' })?.next_cursor).toBe('5');
    expect(parseEventsPage({ items: [event()], next_cursor: null })?.items).toHaveLength(1);
    expect(parseEventsPage({ items: [event(), { id: 1 }], next_cursor: null })).toBeNull();
    expect(parseEventsPage({ items: [], next_cursor: 5 })).toBeNull();
    expect(parseEventsPage({ items: 'nope', next_cursor: null })).toBeNull();
  });

  it('parses stats and requires every status', () => {
    expect(parseStats(stats)).toEqual(stats);
    expect(parseStats({ total: 1, by_status: { done: 1 } })).toBeNull();
    expect(parseStats({ total: '1', by_status: stats.by_status })).toBeNull();
  });

  it('ships a snapshot that satisfies the same validation as live data', () => {
    expect(snapshot.events.every((item) => parseEvent(item) !== null)).toBe(true);
    expect(parseStats(snapshot.stats)).not.toBeNull();
    expect(Number.isNaN(Date.parse(snapshot.capturedAt))).toBe(false);
    const ids = snapshot.events.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(snapshot.stats.total).toBe(snapshot.events.length);
    for (const status of ['pending', 'processing', 'done', 'failed', 'dead'] as const) {
      expect(snapshot.events.filter((item) => item.status === status)).toHaveLength(
        snapshot.stats.by_status[status],
      );
    }
  });
});

describe('processing time', () => {
  it('is processed_at minus received_at in milliseconds', () => {
    expect(processingMs(event())).toBe(700);
  });

  it('is null when unprocessed or when timestamps are unusable', () => {
    expect(processingMs(event({ processed_at: null }))).toBeNull();
    expect(processingMs(event({ processed_at: 'garbage' }))).toBeNull();
    expect(processingMs(event({ processed_at: '2026-12-07T09:59:00.000Z' }))).toBeNull();
  });

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0 ms');
    expect(formatDuration(702)).toBe('702 ms');
    expect(formatDuration(1500)).toBe('1.5 s');
    expect(formatDuration(180_000)).toBe('3 min');
  });

  it('summarises only processed events: odd, even and empty sets', () => {
    const at = (ms: number) =>
      event({ processed_at: new Date(Date.parse('2026-12-07T10:00:00.000Z') + ms).toISOString() });
    expect(summarizeLatency([])).toBeNull();
    expect(summarizeLatency([event({ processed_at: null, status: 'dead' })])).toBeNull();
    expect(summarizeLatency([at(100), at(900), at(300)])).toEqual({
      count: 3,
      medianMs: 300,
      maxMs: 900,
    });
    expect(summarizeLatency([at(100), at(300), event({ processed_at: null })])).toEqual({
      count: 2,
      medianMs: 200,
      maxMs: 300,
    });
  });

  it('formats relative time', () => {
    expect(formatAgo(1000)).toBe('just now');
    expect(formatAgo(42_000)).toBe('42s ago');
    expect(formatAgo(5 * 60_000)).toBe('5 min ago');
    expect(formatAgo(3 * 3_600_000)).toBe('3 h ago');
    expect(formatAgo(-500)).toBe('just now');
  });
});

describe('list helpers', () => {
  it('filters locally by status and exact topic', () => {
    expect(filterEvents(fallback.events, { status: '', topic: '' })).toHaveLength(3);
    expect(filterEvents(fallback.events, { status: 'dead', topic: '' }).map((e) => e.id)).toEqual([
      '3',
    ]);
    expect(
      filterEvents(fallback.events, { status: '', topic: 'customers/create' }).map((e) => e.id),
    ).toEqual(['2']);
    expect(filterEvents(fallback.events, { status: 'dead', topic: 'customers/create' })).toEqual(
      [],
    );
    expect(filterEvents(fallback.events, { status: '', topic: 'orders' })).toHaveLength(0);
  });

  it('appends pages without duplicating ids and keeps order', () => {
    const merged = appendUnique(
      [event({ id: '5' }), event({ id: '4' })],
      [event({ id: '4' }), event({ id: '3' })],
    );
    expect(merged.map((e) => e.id)).toEqual(['5', '4', '3']);
  });
});

describe('dashboard state', () => {
  const start = (state: DashboardState, generation: number, now = 1000, filters = state.filters) =>
    dashboardReducer(state, { type: 'refresh-start', generation, filters, now });
  const ok = (
    state: DashboardState,
    generation: number,
    p: EventsPage = page([event({ id: '2' }), event({ id: '1' })], '1'),
    now = 2000,
  ) => dashboardReducer(state, { type: 'refresh-ok', generation, page: p, stats, now });
  const fail = (
    state: DashboardState,
    generation: number,
    failure: Parameters<typeof describeFailure>[0] = { kind: 'network' },
    now = 3000,
  ) => dashboardReducer(state, { type: 'refresh-fail', generation, failure, now, fallback });

  it('goes from loading to live on the first successful refresh', () => {
    let state = start(initialState(), 1);
    expect(state).toMatchObject({ source: 'loading', refreshing: true });
    state = ok(state, 1);
    expect(state).toMatchObject({
      source: 'live',
      loaded: true,
      refreshing: false,
      failure: null,
      nextCursor: '1',
      lastLiveAt: 2000,
    });
    expect(state.stats).toEqual(stats);
    expect(state.knownTopics).toEqual(['orders/create']);
  });

  it('falls back to the snapshot when the first load fails', () => {
    const state = fail(start(initialState(), 1), 1);
    expect(state.source).toBe('snapshot');
    expect(state.events).toHaveLength(3);
    expect(state.stats).toEqual(stats);
    expect(state.failure).toEqual({ kind: 'network' });
    expect(state.nextCursor).toBeNull();
    expect(state.knownTopics).toEqual(['customers/create', 'orders/create']);
  });

  it('applies the active filters to the snapshot', () => {
    let state = start(initialState(), 1, 1000, { status: 'dead', topic: '' });
    state = fail(state, 1);
    expect(state.source).toBe('snapshot');
    expect(state.events.map((e) => e.id)).toEqual(['3']);
  });

  it('keeps live data and reports the failure when a later refresh fails', () => {
    const live = ok(start(initialState(), 1), 1);
    const state = fail(start(live, 2, 20_000), 2, { kind: 'timeout' }, 31_000);
    expect(state.source).toBe('live');
    expect(state.events).toEqual(live.events);
    expect(state.failure).toEqual({ kind: 'timeout' });
    expect(state.refreshing).toBe(false);
  });

  it('recovers from the snapshot when the live API comes back', () => {
    const snap = fail(start(initialState(), 1), 1);
    const state = ok(start(snap, 2, 70_000), 2);
    expect(state).toMatchObject({ source: 'live', failure: null });
    expect(state.events).toHaveLength(2);
  });

  it('ignores a response from a superseded refresh', () => {
    let state = start(initialState(), 1);
    state = start(state, 2, 1500);
    const afterOld = ok(state, 1, page([event({ id: '99' })]));
    expect(afterOld).toBe(state);
    expect(fail(state, 1)).toBe(state);
    const afterNew = ok(state, 2);
    expect(afterNew.events.map((e) => e.id)).toEqual(['2', '1']);
  });

  it('out-of-order replies: the older refresh finishing last cannot overwrite newer data', () => {
    let state = start(initialState(), 1);
    state = start(state, 2, 1500);
    state = ok(state, 2, page([event({ id: '8' })]));
    state = ok(state, 1, page([event({ id: '7' })]));
    expect(state.events.map((e) => e.id)).toEqual(['8']);
  });

  it('clears rows when the filters change so rows never disagree with the filter', () => {
    const live = ok(start(initialState(), 1), 1);
    const changed = start(live, 2, 5000, { status: 'dead', topic: '' });
    expect(changed).toMatchObject({
      events: [],
      loaded: false,
      source: 'loading',
      nextCursor: null,
    });
    expect(changed.filters.status).toBe('dead');
  });

  it('an unchanged-filter refresh keeps current rows while loading', () => {
    const live = ok(start(initialState(), 1), 1);
    const again = start(live, 2, 20_000);
    expect(again.events).toEqual(live.events);
    expect(again.source).toBe('live');
  });

  it('appends a further page and ignores it when a refresh happened meanwhile', () => {
    const live = ok(start(initialState(), 1), 1);
    const loading = dashboardReducer(live, { type: 'more-start', generation: 1 });
    expect(loading.loadingMore).toBe(true);
    const more = dashboardReducer(loading, {
      type: 'more-ok',
      generation: 1,
      page: page([event({ id: '1' }), event({ id: '0', topic: 'orders/updated' })]),
    });
    expect(more.events.map((e) => e.id)).toEqual(['2', '1', '0']);
    expect(more.nextCursor).toBeNull();
    expect(more.loadingMore).toBe(false);
    expect(more.knownTopics).toContain('orders/updated');

    const refreshed = start(loading, 2, 9000);
    expect(refreshed.loadingMore).toBe(false);
    const stale = dashboardReducer(refreshed, {
      type: 'more-ok',
      generation: 1,
      page: page([event({ id: '0' })]),
    });
    expect(stale).toBe(refreshed);
  });

  it('does not start loading more without a cursor, in snapshot mode, or twice', () => {
    const snap = fail(start(initialState(), 1), 1);
    expect(dashboardReducer(snap, { type: 'more-start', generation: 1 })).toBe(snap);
    const live = ok(start(initialState(), 1), 1, page([event()], null));
    expect(dashboardReducer(live, { type: 'more-start', generation: 1 })).toBe(live);
    const withCursor = ok(start(initialState(), 1), 1);
    const loading = dashboardReducer(withCursor, { type: 'more-start', generation: 1 });
    expect(dashboardReducer(loading, { type: 'more-start', generation: 1 })).toBe(loading);
  });

  it('records a failed load-more without losing rows', () => {
    const live = ok(start(initialState(), 1), 1);
    const loading = dashboardReducer(live, { type: 'more-start', generation: 1 });
    const state = dashboardReducer(loading, {
      type: 'more-fail',
      generation: 1,
      failure: { kind: 'http', status: 502 },
      now: 4000,
    });
    expect(state.events).toEqual(live.events);
    expect(state.moreFailure).toEqual({ kind: 'http', status: 502 });
    expect(state.loadingMore).toBe(false);
  });

  it('describes every failure in plain words', () => {
    expect(describeFailure({ kind: 'network' })).toMatch(/could not be reached/);
    expect(describeFailure({ kind: 'timeout' })).toMatch(/too long/);
    expect(describeFailure({ kind: 'rate-limited', retryAfterSeconds: 12 })).toMatch(/12s/);
    expect(describeFailure({ kind: 'rate-limited' })).toMatch(/60s/);
    expect(describeFailure({ kind: 'bad-request' })).toMatch(/400/);
    expect(describeFailure({ kind: 'http', status: 503 })).toMatch(/503/);
    expect(describeFailure({ kind: 'invalid' })).toMatch(/unexpected/);
  });
});

describe('request pacing', () => {
  const live = (): DashboardState =>
    dashboardReducer(
      dashboardReducer(initialState(), {
        type: 'refresh-start',
        generation: 1,
        filters: initialState().filters,
        now: 0,
      }),
      { type: 'refresh-ok', generation: 1, page: page([event()], '1'), stats, now: 100 },
    );

  it('refreshes automatically every 15 seconds, only while visible and idle', () => {
    const state = live();
    expect(shouldAutoRefresh(state, 14_999, false)).toBe(false);
    expect(shouldAutoRefresh(state, 15_000, false)).toBe(true);
    expect(shouldAutoRefresh(state, 60_000, true)).toBe(false);
    expect(shouldAutoRefresh({ ...state, refreshing: true }, 60_000, false)).toBe(false);
    expect(shouldAutoRefresh(initialState(), 60_000, false)).toBe(false);
  });

  it('retries far less often while only the snapshot is available', () => {
    const snap = dashboardReducer(
      dashboardReducer(initialState(), {
        type: 'refresh-start',
        generation: 1,
        filters: initialState().filters,
        now: 0,
      }),
      { type: 'refresh-fail', generation: 1, failure: { kind: 'network' }, now: 50, fallback },
    );
    expect(shouldAutoRefresh(snap, 30_000, false)).toBe(false);
    expect(shouldAutoRefresh(snap, 60_000, false)).toBe(true);
  });

  it('pauses every request until Retry-After has passed after a 429', () => {
    const limited = dashboardReducer(
      dashboardReducer(live(), {
        type: 'refresh-start',
        generation: 2,
        filters: initialState().filters,
        now: 20_000,
      }),
      {
        type: 'refresh-fail',
        generation: 2,
        failure: { kind: 'rate-limited', retryAfterSeconds: 45 },
        now: 20_500,
        fallback,
      },
    );
    expect(limited.retryAfter).toBe(65_500);
    expect(shouldAutoRefresh(limited, 60_000, false)).toBe(false);
    expect(canManualRefresh(limited, 60_000)).toBe(false);
    expect(canRequestMore(limited, 60_000)).toBe(false);
    expect(shouldAutoRefresh(limited, 65_500, false)).toBe(true);
    expect(canManualRefresh(limited, 65_500)).toBe(true);
  });

  it('uses the default back-off when Retry-After was unreadable', () => {
    const limited = dashboardReducer(
      dashboardReducer(initialState(), {
        type: 'refresh-start',
        generation: 1,
        filters: initialState().filters,
        now: 0,
      }),
      {
        type: 'refresh-fail',
        generation: 1,
        failure: { kind: 'rate-limited' },
        now: 1000,
        fallback,
      },
    );
    expect(limited.retryAfter).toBe(61_000);
  });

  it('enforces a 5 second cooldown for manual refresh', () => {
    const state = live();
    expect(canManualRefresh(state, 4_999)).toBe(false);
    expect(canManualRefresh(state, 5_000)).toBe(true);
    expect(canManualRefresh(initialState(), 0)).toBe(true);
    expect(canManualRefresh({ ...state, refreshing: true }, 60_000)).toBe(false);
  });

  it('allows loading more only in live mode with a cursor and no request in flight', () => {
    const state = live();
    expect(canRequestMore(state, 1000)).toBe(true);
    expect(canRequestMore({ ...state, loadingMore: true }, 1000)).toBe(false);
    expect(canRequestMore({ ...state, refreshing: true }, 1000)).toBe(false);
    expect(canRequestMore({ ...state, nextCursor: null }, 1000)).toBe(false);
    expect(canRequestMore({ ...state, source: 'snapshot' }, 1000)).toBe(false);
  });
});

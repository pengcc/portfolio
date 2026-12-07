import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DashboardView, type DashboardViewProps, formatTimestamp } from './Dashboard';
import { type DashboardState, dashboardReducer, initialState } from './model';
import { snapshot } from './snapshot';

const noop = () => {};

function render(state: DashboardState, overrides: Partial<DashboardViewProps> = {}): string {
  return renderToStaticMarkup(
    <DashboardView
      state={state}
      now={Date.parse('2026-12-07T12:00:00Z')}
      snapshotCapturedAt={snapshot.capturedAt}
      canRefresh
      canLoadMore
      canFilter
      onRefresh={noop}
      onFilters={noop}
      onLoadMore={noop}
      {...overrides}
    />,
  );
}

function liveState(): DashboardState {
  const started = dashboardReducer(initialState(), {
    type: 'refresh-start',
    generation: 1,
    filters: initialState().filters,
    now: Date.parse('2026-12-07T11:59:30Z'),
  });
  return dashboardReducer(started, {
    type: 'refresh-ok',
    generation: 1,
    page: { items: snapshot.events.slice(0, 20), next_cursor: '8' },
    stats: snapshot.stats,
    now: Date.parse('2026-12-07T11:59:30Z'),
  });
}

function snapshotState(): DashboardState {
  const started = dashboardReducer(initialState(), {
    type: 'refresh-start',
    generation: 1,
    filters: initialState().filters,
    now: 0,
  });
  return dashboardReducer(started, {
    type: 'refresh-fail',
    generation: 1,
    failure: { kind: 'network' },
    now: 0,
    fallback: snapshot,
  });
}

describe('dashboard view', () => {
  it('always labels the data as simulated and the page as read-only', () => {
    for (const state of [initialState(), liveState(), snapshotState()]) {
      const html = render(state);
      expect(html).toContain('every event is simulated');
      expect(html).toContain('cannot create');
    }
  });

  it('shows a loading state before any data arrives', () => {
    const html = render(initialState());
    expect(html).toContain('Connecting to the live API');
    expect(html).toContain('Loading events');
    expect(html).not.toContain('<table');
  });

  it('renders live totals, rows and a load-more button', () => {
    const html = render(liveState());
    expect(html).toContain('Live data');
    expect(html).toContain('Updated 30s ago');
    expect(html).toContain('<strong>21</strong> events in total');
    expect(html).toContain('16</span>');
    expect(html).toContain('Load more');
    expect(html).toContain('20 shown, newest first (more available)');
    expect(html).toContain('badge-dead');
    expect(html).toContain('Processing time (received');
    expect(html).not.toContain('saved snapshot');
  });

  it('explains the fallback and offers no pagination while showing the snapshot', () => {
    const html = render(snapshotState());
    expect(html).toContain('Showing a saved snapshot');
    expect(html).toContain('the live API is not available');
    expect(html).toContain('could not be reached');
    expect(html).toContain('21 shown, newest first');
    expect(html).not.toContain('Load more');
  });

  it('keeps live rows and warns when a later refresh failed', () => {
    const base = liveState();
    const failed = dashboardReducer(
      dashboardReducer(base, {
        type: 'refresh-start',
        generation: 2,
        filters: base.filters,
        now: Date.parse('2026-12-07T11:59:45Z'),
      }),
      {
        type: 'refresh-fail',
        generation: 2,
        failure: { kind: 'rate-limited', retryAfterSeconds: 30 },
        now: Date.parse('2026-12-07T11:59:46Z'),
        fallback: snapshot,
      },
    );
    const html = render(failed, { canRefresh: false, canFilter: false });
    expect(html).toContain('Live data');
    expect(html).toContain('the latest refresh failed');
    expect(html).toContain('waiting 30s');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Refresh now/);
    expect(html).toMatch(/<select[^>]*disabled/);
  });

  it('shows an empty state when filters match nothing', () => {
    const state = { ...liveState(), events: [], nextCursor: null };
    expect(render(state)).toContain('No events match these filters');
  });

  it('offers only observed topics and the five documented statuses as filters', () => {
    const html = render(liveState());
    for (const status of ['pending', 'processing', 'done', 'failed', 'dead']) {
      expect(html).toContain(`<option value="${status}">${status}</option>`);
    }
    expect(html).toContain('<option value="orders/create">orders/create</option>');
    expect(html).toContain('<option value="customers/create">customers/create</option>');
  });

  it('exposes row details through accessible, initially collapsed controls', () => {
    const html = render(liveState());
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="event-27-details"');
    expect(html).not.toContain('Correlation ID');
  });

  it('formats timestamps safely', () => {
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp('not a date')).toBe('not a date');
    expect(formatTimestamp('2026-12-07T10:00:00Z')).toMatch(/2026/);
  });
});

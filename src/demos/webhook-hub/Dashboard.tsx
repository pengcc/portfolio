import { Fragment, useState } from 'react';
import {
  type DashboardState,
  describeFailure,
  type EventStatus,
  type Failure,
  type Filters,
  formatAgo,
  formatDuration,
  processingMs,
  STATUSES,
  summarizeLatency,
  type WebhookEvent,
} from './model';

const STATUS_HELP: Record<EventStatus, string> = {
  pending: 'Waiting to be processed',
  processing: 'Being processed now',
  done: 'Processed successfully',
  failed: 'Failed, will be retried',
  dead: 'Retries used up (dead letter)',
};

export function formatTimestamp(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' }).format(
    date,
  );
}

export function StatusBadge({ status }: { status: EventStatus }) {
  return <span className={`badge badge-${status}`}>{status}</span>;
}

function Banner({
  state,
  now,
  capturedAt,
}: {
  state: DashboardState;
  now: number;
  capturedAt: string;
}) {
  const failure: Failure | null = state.failure;
  let headline: string;
  if (state.source === 'loading') headline = 'Connecting to the live API…';
  else if (state.source === 'live') headline = 'Live data';
  else headline = `Showing a saved snapshot from ${formatTimestamp(capturedAt)}`;

  return (
    <section
      className={`banner banner-${state.source}${failure ? ' has-failure' : ''}`}
      aria-label="Data source"
    >
      <div role="status">
        <strong>{headline}</strong>
        {failure && state.source === 'snapshot' && <> — the live API is not available.</>}
        {failure && state.source === 'live' && (
          <> — the latest refresh failed; showing the last data received.</>
        )}
        {failure && <p className="banner-detail">{describeFailure(failure)}</p>}
      </div>
      {state.lastLiveAt !== null && (
        <span className="banner-age">Updated {formatAgo(now - state.lastLiveAt)}</span>
      )}
    </section>
  );
}

function StatsPanel({ state }: { state: DashboardState }) {
  const stats = state.stats;
  const latency = summarizeLatency(state.events);
  return (
    <section className="panel" aria-labelledby="stats-heading">
      <div className="panel-head">
        <h2 id="stats-heading">Processing status</h2>
        {stats && (
          <p className="total">
            <strong>{stats.total}</strong> events in total
          </p>
        )}
      </div>
      {stats ? (
        <>
          <div className="share-bar" aria-hidden="true">
            {STATUSES.filter((status) => stats.by_status[status] > 0).map((status) => (
              <span
                key={status}
                className={`share share-${status}`}
                style={{ flexGrow: stats.by_status[status] }}
              />
            ))}
          </div>
          <ul className="stat-cards">
            {STATUSES.map((status) => (
              <li
                key={status}
                className={`stat-card${stats.by_status[status] === 0 ? ' zero' : ''}`}
              >
                <StatusBadge status={status} />
                <span className="stat-count">{stats.by_status[status]}</span>
                <span className="stat-help">{STATUS_HELP[status]}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">Loading totals…</p>
      )}
      <p className="latency">
        {latency ? (
          <>
            Processing time (received → processed), across the {latency.count} processed events
            loaded: median <strong>{formatDuration(latency.medianMs)}</strong>, slowest{' '}
            <strong>{formatDuration(latency.maxMs)}</strong>.
          </>
        ) : (
          'Processing time appears once loaded events have been processed.'
        )}
      </p>
    </section>
  );
}

function Controls({
  state,
  canRefresh,
  canFilter,
  onRefresh,
  onFilters,
}: {
  state: DashboardState;
  canRefresh: boolean;
  canFilter: boolean;
  onRefresh: () => void;
  onFilters: (filters: Filters) => void;
}) {
  const topics =
    state.knownTopics.includes(state.filters.topic) || !state.filters.topic
      ? state.knownTopics
      : [...state.knownTopics, state.filters.topic];
  return (
    <form className="controls" onSubmit={(event) => event.preventDefault()}>
      <label>
        <span>Status</span>
        <select
          value={state.filters.status}
          disabled={!canFilter}
          onChange={(event) =>
            onFilters({ ...state.filters, status: event.target.value as Filters['status'] })
          }
        >
          <option value="">All statuses</option>
          {STATUSES.map((status) => (
            <option key={status} value={status}>
              {status}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>Topic</span>
        <select
          value={state.filters.topic}
          disabled={!canFilter}
          onChange={(event) => onFilters({ ...state.filters, topic: event.target.value })}
        >
          <option value="">All topics</option>
          {topics.map((topic) => (
            <option key={topic} value={topic}>
              {topic}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="secondary" onClick={onRefresh} disabled={!canRefresh}>
        {state.refreshing ? 'Refreshing…' : 'Refresh now'}
      </button>
    </form>
  );
}

function EventRows({ event }: { event: WebhookEvent }) {
  const [open, setOpen] = useState(false);
  const duration = processingMs(event);
  const detailsId = `event-${event.id}-details`;
  return (
    <Fragment>
      <tr className={event.status === 'dead' ? 'row-dead' : undefined}>
        <th scope="row" className="mono">
          #{event.id}
        </th>
        <td>{event.topic}</td>
        <td>
          <StatusBadge status={event.status} />
          {event.has_error && <span className="error-tag">error</span>}
        </td>
        <td className="num">{event.attempts}</td>
        <td className="nowrap">{formatTimestamp(event.received_at)}</td>
        <td className="num">{duration === null ? '—' : formatDuration(duration)}</td>
        <td>
          <button
            type="button"
            className="link-button"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide' : 'Details'}
            <span className="sr-only"> for event {event.id}</span>
          </button>
        </td>
      </tr>
      {open && (
        <tr className="details-row" id={detailsId}>
          <td colSpan={7}>
            <dl className="details">
              <div>
                <dt>Event ID</dt>
                <dd className="mono">{event.event_id}</dd>
              </div>
              <div>
                <dt>Correlation ID</dt>
                <dd className="mono">{event.correlation_id ?? '—'}</dd>
              </div>
              <div>
                <dt>Source / shop</dt>
                <dd>
                  {event.source} / {event.shop}
                </dd>
              </div>
              <div>
                <dt>Processed at</dt>
                <dd>{formatTimestamp(event.processed_at)}</dd>
              </div>
              <div>
                <dt>Next attempt</dt>
                <dd>{formatTimestamp(event.next_attempt_at)}</dd>
              </div>
              <div>
                <dt>Error</dt>
                <dd>
                  {event.has_error
                    ? 'An error was recorded. The API deliberately does not expose its text.'
                    : 'None recorded'}
                </dd>
              </div>
            </dl>
          </td>
        </tr>
      )}
    </Fragment>
  );
}

function EventsTable({
  state,
  canLoadMore,
  onLoadMore,
}: {
  state: DashboardState;
  canLoadMore: boolean;
  onLoadMore: () => void;
}) {
  const waiting = state.source === 'loading' || (state.refreshing && state.events.length === 0);
  return (
    <section className="panel" aria-labelledby="events-heading">
      <div className="panel-head">
        <h2 id="events-heading">Events</h2>
        <p className="muted">
          {state.source === 'live' || state.source === 'snapshot'
            ? `${state.events.length} shown, newest first${state.nextCursor ? ' (more available)' : ''}`
            : ''}
        </p>
      </div>
      {waiting ? (
        <p className="empty" role="status">
          Loading events…
        </p>
      ) : state.events.length === 0 ? (
        <p className="empty">No events match these filters.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Webhook events, newest first</caption>
            <thead>
              <tr>
                <th scope="col">ID</th>
                <th scope="col">Topic</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  Attempts
                </th>
                <th scope="col">Received</th>
                <th scope="col" className="num">
                  Processing time
                </th>
                <th scope="col">
                  <span className="sr-only">Details</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {state.events.map((event) => (
                <EventRows key={event.id} event={event} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {state.moreFailure && (
        <p className="inline-error" role="alert">
          Could not load more events. {describeFailure(state.moreFailure)}
        </p>
      )}
      {state.source === 'live' && state.nextCursor && (
        <button
          type="button"
          className="secondary load-more"
          onClick={onLoadMore}
          disabled={!canLoadMore}
        >
          {state.loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
    </section>
  );
}

export interface DashboardViewProps {
  state: DashboardState;
  now: number;
  snapshotCapturedAt: string;
  canRefresh: boolean;
  canLoadMore: boolean;
  canFilter: boolean;
  onRefresh: () => void;
  onFilters: (filters: Filters) => void;
  onLoadMore: () => void;
}

export function DashboardView(props: DashboardViewProps) {
  const { state, now, snapshotCapturedAt } = props;
  return (
    <main className="page">
      <header className="topbar">
        <a className="home-link" href="/">
          ↖ Portfolio
        </a>
        <span className="top-label">READ-ONLY DASHBOARD</span>
        <a
          className="source-link"
          href="https://github.com/pengcc/portfolio/tree/main/src/demos/webhook-hub"
        >
          View source ↗
        </a>
      </header>

      <section className="intro">
        <p className="eyebrow">WEBHOOK HUB</p>
        <h1>Order webhook events</h1>
        <p className="lead">
          A live view of a webhook receiver: which events arrived, how they were processed and which
          ones ended up as dead letters. The page only reads metadata; it cannot create, replay or
          delete events.
        </p>
        <p className="notice">Demo data: every event is simulated, none come from real shops.</p>
      </section>

      <Banner state={state} now={now} capturedAt={snapshotCapturedAt} />
      <StatsPanel state={state} />
      <Controls
        state={state}
        canRefresh={props.canRefresh}
        canFilter={props.canFilter}
        onRefresh={props.onRefresh}
        onFilters={props.onFilters}
      />
      <EventsTable state={state} canLoadMore={props.canLoadMore} onLoadMore={props.onLoadMore} />

      <footer className="foot">
        <p>
          Refreshes automatically every 15 seconds while this tab is visible (two requests each).
          The API allows 60 requests per minute per visitor, so the page backs off when asked to.
          Payloads and error messages are intentionally not exposed by the API.
        </p>
      </footer>
    </main>
  );
}

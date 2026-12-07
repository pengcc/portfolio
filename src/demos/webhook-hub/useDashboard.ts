import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { failureOf, fetchEventsPage, fetchStats } from './api';
import {
  canManualRefresh,
  canRequestMore,
  dashboardReducer,
  type Filters,
  initialState,
  isRateLimited,
  shouldAutoRefresh,
} from './model';
import { snapshot } from './snapshot';

/**
 * Wires the pure reducer to the network. Each refresh gets a new generation and aborts the
 * previous requests; responses from older generations are ignored by the reducer.
 */
export function useDashboard() {
  const [state, dispatch] = useReducer(dashboardReducer, undefined, () => initialState());
  const [now, setNow] = useState(() => Date.now());
  const stateRef = useRef(state);
  stateRef.current = state;
  const generationRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback((filters: Filters) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const generation = ++generationRef.current;
    dispatch({ type: 'refresh-start', generation, filters, now: Date.now() });
    // Two requests per refresh: the current first page and the (server-cached) totals.
    Promise.all([
      fetchEventsPage(filters, null, { signal: controller.signal }),
      fetchStats({ signal: controller.signal }),
    ]).then(
      ([page, stats]) => dispatch({ type: 'refresh-ok', generation, page, stats, now: Date.now() }),
      (error: unknown) =>
        dispatch({
          type: 'refresh-fail',
          generation,
          failure: failureOf(error),
          now: Date.now(),
          fallback: snapshot,
        }),
    );
  }, []);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (!canRequestMore(current, Date.now()) || !current.nextCursor) return;
    const generation = generationRef.current;
    const signal = abortRef.current?.signal;
    dispatch({ type: 'more-start', generation });
    fetchEventsPage(current.filters, current.nextCursor, { signal }).then(
      (page) => dispatch({ type: 'more-ok', generation, page }),
      (error: unknown) =>
        dispatch({ type: 'more-fail', generation, failure: failureOf(error), now: Date.now() }),
    );
  }, []);

  useEffect(() => {
    refresh(stateRef.current.filters);
    return () => abortRef.current?.abort();
  }, [refresh]);

  // One-second clock drives the "updated … ago" label and the background refresh schedule.
  useEffect(() => {
    const timer = setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (shouldAutoRefresh(stateRef.current, tick, document.hidden)) {
        refresh(stateRef.current.filters);
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [refresh]);

  return {
    state,
    now,
    canRefresh: canManualRefresh(state, now),
    canLoadMore: canRequestMore(state, now),
    canFilter: !isRateLimited(state, now),
    refresh: () => refresh(stateRef.current.filters),
    setFilters: refresh,
    loadMore,
  };
}

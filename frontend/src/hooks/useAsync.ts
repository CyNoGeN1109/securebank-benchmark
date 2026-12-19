import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isApiError } from '../api/errors';

export interface AsyncState<T> {
  data: T | undefined;
  error: ApiError | undefined;
  loading: boolean;
  reload: () => void;
  setData: (updater: T | ((prev: T | undefined) => T | undefined)) => void;
}

/**
 * Loads data with an AbortController tied to the component lifecycle and the given deps.
 * Stale responses (from a previous deps generation) are discarded.
 */
export function useAsync<T>(fn: (signal: AbortSignal) => Promise<T>, deps: ReadonlyArray<unknown>): AsyncState<T> {
  const [data, setDataState] = useState<T | undefined>(undefined);
  const [error, setError] = useState<ApiError | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setError(undefined);
    fnRef
      .current(ctrl.signal)
      .then((d) => {
        if (!ctrl.signal.aborted) setDataState(() => d);
      })
      .catch((e: unknown) => {
        if (ctrl.signal.aborted) return;
        if (isApiError(e) && e.kind === 'aborted') return;
        setError(isApiError(e) ? e : new ApiError('server', 0, 'CLIENT_ERROR', 'Something went wrong.'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback((u: T | ((prev: T | undefined) => T | undefined)) => {
    setDataState((prev) => (typeof u === 'function' ? (u as (p: T | undefined) => T | undefined)(prev) : u));
  }, []);
  return { data, error, loading, reload, setData };
}

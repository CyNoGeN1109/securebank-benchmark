import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isApiError } from '../api/errors';
import type { Page } from '../api/types';

/**
 * Keyset ("load more") pagination over `{ items, nextCursor }` endpoints. Resets whenever
 * `resetKey` changes (e.g. filters). Concurrent loads are serialized.
 */
export function useCursorList<T>(
  fetchPage: (cursor: string | null, signal: AbortSignal) => Promise<Page<T>>,
  resetKey: string,
) {
  const [items, setItems] = useState<T[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ApiError | undefined>();
  const ctrlRef = useRef<AbortController | null>(null);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  const load = useCallback(async (from: string | null, replace: boolean) => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setLoading(true);
    setError(undefined);
    try {
      const page = await fetchRef.current(from, ctrl.signal);
      if (ctrl.signal.aborted) return;
      setItems((prev) => (replace ? page.items : prev.concat(page.items)));
      setCursor(page.nextCursor);
      setHasMore(Boolean(page.nextCursor));
    } catch (e) {
      if (ctrl.signal.aborted || (isApiError(e) && e.kind === 'aborted')) return;
      setError(isApiError(e) ? e : new ApiError('server', 0, 'CLIENT_ERROR', 'Something went wrong.'));
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setItems([]);
    setCursor(null);
    void load(null, true);
    return () => ctrlRef.current?.abort();
  }, [resetKey, load]);

  const loadMore = useCallback(() => {
    if (!loading && cursor) void load(cursor, false);
  }, [loading, cursor, load]);

  const refresh = useCallback(() => void load(null, true), [load]);

  return { items, setItems, hasMore, loading, error, loadMore, refresh };
}

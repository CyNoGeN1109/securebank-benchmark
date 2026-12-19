import { useCallback, useState } from 'react';
import { useAccessReason, AccessReasonCancelled } from '../../components/AccessReasonProvider';
import { useAsync } from '../../hooks/useAsync';
import { ApiError } from '../../api/errors';
import type { Page } from '../../api/types';
import { useCursorList } from '../../hooks/useCursorList';

const CANCELLED = new ApiError('forbidden', 0, 'ACCESS_REASON_REQUIRED', 'An access reason is required to view this data.');

/** useAsync variant for staff reads: obtains the (cached) access reason first. */
export function useStaffAsync<T>(fn: (reason: string, signal: AbortSignal) => Promise<T>, deps: ReadonlyArray<unknown>) {
  const { ensureReason } = useAccessReason();
  const [attempt, setAttempt] = useState(0);
  const state = useAsync(async (signal) => {
    let reason: string;
    try {
      reason = await ensureReason();
    } catch (e) {
      if (e instanceof AccessReasonCancelled) throw CANCELLED;
      throw e;
    }
    return fn(reason, signal);
  }, [...deps, attempt]);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  return { ...state, needsReason: state.error?.code === 'ACCESS_REASON_REQUIRED', retry };
}

export function useStaffCursorList<T>(fetchPage: (reason: string, cursor: string | null, signal: AbortSignal) => Promise<Page<T>>, resetKey: string) {
  const { ensureReason } = useAccessReason();
  return useCursorList<T>(async (cursor, signal) => {
    let reason: string;
    try {
      reason = await ensureReason();
    } catch (e) {
      if (e instanceof AccessReasonCancelled) throw CANCELLED;
      throw e;
    }
    return fetchPage(reason, cursor, signal);
  }, resetKey);
}

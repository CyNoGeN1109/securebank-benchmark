import { useCallback, useMemo, useRef } from 'react';
import { newIdempotencyKey } from '../api/client';

/**
 * One Idempotency-Key per logical submission. The key is derived lazily and REUSED for every
 * retry while the submission fingerprint (the normalized form values) is unchanged, so a
 * double click, a network retry or a step-up retry can never move money twice. Once the
 * server confirms success, call `rotate()` to start a fresh submission.
 */
export function useIdempotencyKey(fingerprint: string) {
  const state = useRef<{ fp: string; key: string } | null>(null);

  const keyFor = useCallback((): string => {
    if (!state.current || state.current.fp !== fingerprint) {
      state.current = { fp: fingerprint, key: newIdempotencyKey() };
    }
    return state.current.key;
  }, [fingerprint]);

  const rotate = useCallback(() => {
    state.current = null;
  }, []);

  return useMemo(() => ({ keyFor, rotate }), [keyFor, rotate]);
}

/** Stable fingerprint for an object of primitive form values (key order independent). */
export function fingerprintOf(values: Record<string, string | number | boolean | null | undefined>): string {
  return JSON.stringify(Object.keys(values).sort().map((k) => [k, values[k] ?? null]));
}

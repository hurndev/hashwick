import { useCallback, useRef } from 'react';

/**
 * Runs at most one invocation at a time. Network events and wallet responses can race; this
 * makes the guard explicit instead of scattering ad-hoc boolean refs through components.
 */
export function useSingleFlight(): <T>(task: () => Promise<T>) => Promise<T | undefined> {
  const inFlight = useRef(false);
  return useCallback(async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    try {
      return await task();
    } finally {
      inFlight.current = false;
    }
  }, []);
}

import { useEffect, useRef, useState } from "react";
import { POLL_MS } from "../config";

export interface Async<T> { data: T | undefined; error: string | undefined; loading: boolean; refresh: () => void; }

/** Runs fn on mount, when deps change, and every `ms` (0 = once). Keeps last data across refreshes. */
export function usePoll<T>(fn: () => Promise<T>, deps: unknown[] = [], ms = POLL_MS): Async<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      try {
        const d = await fnRef.current();
        if (!alive) return;
        setData(d); setError(undefined);
      } catch (e) {
        if (!alive) return;
        console.error(e);
        setError(e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message : String(e));
      } finally {
        if (alive) setLoading(false);
        if (alive && ms > 0) timer = setTimeout(run, document.hidden ? ms * 3 : ms);
      }
    };
    setLoading(true);
    run();
    return () => { alive = false; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, ms]);
  return { data, error, loading, refresh: () => setTick((t) => t + 1) };
}

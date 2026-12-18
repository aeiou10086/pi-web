import { useEffect, useRef, useState } from "react";
import { fetchInitialSession } from "@/lib/initial-session";
import type { SessionInfo } from "@/lib/types";

interface InitialSessionOptions {
  id?: string | null;
  disabled: boolean;
  sessions: readonly SessionInfo[];
  loading: boolean;
  onRestore: (row: SessionInfo) => void;
  onFallback: (missing: boolean) => void;
}

/** The catalogue can paint first, but cannot overrule a pending direct read. */
export function useInitialSession({ id, disabled, sessions, loading, onRestore, onFallback }: InitialSessionOptions) {
  const restoredRef = useRef(false);
  const [read, setRead] = useState<{ id: string; row: SessionInfo | null } | null>(null);
  const initialRow = read?.id === id ? read?.row : undefined;

  useEffect(() => {
    if (!id || disabled || restoredRef.current) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    let active = true;
    // The first setup in a Strict Mode effect replay is gone by this microtask.
    void Promise.resolve().then(() => fetchInitialSession(id, controller.signal))
      .catch(() => null)
      .then((row) => {
        clearTimeout(timer);
        if (active && !restoredRef.current) setRead({ id, row });
      });
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [id, disabled]);

  useEffect(() => {
    if (disabled || restoredRef.current) return;
    if (id && initialRow === undefined) return;
    if (!initialRow && loading) return;
    if (!id && !sessions.length) return;
    restoredRef.current = true;
    const target = initialRow ?? (id && sessions.find((row) => row.id === id));
    if (target) onRestore(target);
    else onFallback(Boolean(id));
  }, [disabled, id, initialRow, loading, sessions, onRestore, onFallback]);

  return { initialRow, restoredRef };
}

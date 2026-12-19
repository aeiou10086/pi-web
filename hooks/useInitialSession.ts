import { useEffect, useRef, useState } from "react";
import { hasInitialSessionRoute, readInitialSession } from "@/lib/initial-session";
import type { SessionInfo } from "@/lib/types";

interface InitialSessionOptions {
  id?: string | null;
  disabled: boolean;
  sessions: readonly SessionInfo[];
  loading: boolean;
  canCommit?: () => boolean;
  onRestore: (row: SessionInfo) => void;
  onFallback: (missing: boolean, notFoundId?: string) => void;
}

/** The catalogue can paint first, but cannot overrule a pending direct read. */
export function useInitialSession({ id, disabled, sessions, loading, canCommit, onRestore, onFallback }: InitialSessionOptions) {
  const restoredRef = useRef(false);
  const [read, setRead] = useState<{ id: string; result: SessionInfo | "not-found" | null } | null>(null);
  const result = read?.id === id ? read?.result : undefined;
  const initialRow = result === "not-found" ? null : result;

  useEffect(() => {
    if (!id || restoredRef.current) return;
    // With an id, a selected session/cwd means the user got there first.
    // Clearing that selection later must not revive the startup request.
    if (disabled) {
      restoredRef.current = true;
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    let active = true;
    // The first setup in a Strict Mode effect replay is gone by this microtask.
    void Promise.resolve().then(() => readInitialSession(id, controller.signal))
      .catch(() => null)
      .then((result) => {
        clearTimeout(timer);
        if (active && !restoredRef.current) setRead({ id, result: controller.signal.aborted ? null : result });
      });
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [id, disabled]);

  useEffect(() => {
    if (disabled || restoredRef.current) return;
    if (id && result === undefined) return;
    if (!initialRow && loading) return;
    if (!id && !sessions.length) return;
    // Check before either the sidebar cwd or the chat takes ownership. A
    // redirected target still needs this hook's one initial selection.
    if (canCommit && !canCommit()) return;
    restoredRef.current = true;
    const target = id && result === null ? sessions.find((row) => row.id === id) : initialRow;
    if (target && hasInitialSessionRoute(target)) onRestore(target);
    else onFallback(Boolean(id), result === "not-found" && id ? id : undefined);
  }, [disabled, id, result, initialRow, loading, sessions, canCommit, onRestore, onFallback]);

  return { initialRow, restoredRef };
}

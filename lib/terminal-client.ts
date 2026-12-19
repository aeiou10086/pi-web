interface TerminalResponse { id?: string; cwd?: string; remote?: boolean }

/** A restored tab must never attach to an older local shell with the same
 * anchor cwd, or to another SSH workspace. Old local replies have no flag. */
export function verifyTerminalAttachment(result: TerminalResponse, id: string, remote: boolean, restoredCwd?: string): void {
  if (result.id !== id || (result.remote ?? false) !== remote
    || (remote && restoredCwd && result.cwd?.replace(/\\/g, "/") !== restoredCwd.replace(/\\/g, "/"))) {
    throw new Error("Terminal belongs to a different workspace");
  }
}

export async function requestTerminalAttachment(
  { id, cwd, sessionId }: { id: string; cwd: string; sessionId?: string },
  cols: number, rows: number, remote: boolean, restoring: boolean,
): Promise<void> {
  const result = restoring
    ? await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`)
    : await terminalRequest("/api/terminal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, cwd, cols, rows, sessionId, ...(remote ? { remote: true } : {}) }),
    });
  verifyTerminalAttachment(result, id, remote, restoring ? cwd : undefined);
}

export async function terminalRequest(path: string, options?: RequestInit): Promise<TerminalResponse> {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(15_000) });
  const data = await response.json().catch(() => {
    throw new Error(`Terminal request failed (HTTP ${response.status}): server returned an empty or invalid JSON response. Check the pi-web server log.`);
  });
  if (!data || typeof data !== "object") throw new Error(`Terminal request failed (HTTP ${response.status}): invalid JSON response. Check the pi-web server log.`);
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  return data;
}

export function createTerminalWriter(id: string, onError: (error: Error) => void) {
  let pending = Promise.resolve();
  let stopped = false;
  let bufferedInput: { type: "input"; data: string } | null = null;
  const enqueue = (body: Record<string, unknown>) => {
    if (stopped) return;
    pending = pending.then(async () => {
      if (stopped) return;
      if (body === bufferedInput) bufferedInput = null;
      await terminalRequest(`/api/terminal/${encodeURIComponent(id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    }).catch((error: Error) => {
      // Delivery is ambiguous after a network error. Never replay shell input.
      stopped = true;
      onError(error);
    });
  };
  return {
    write(data: string) {
      if (stopped) return;
      for (const chunk of data.match(/[\s\S]{1,32768}/gu) ?? []) {
        if (bufferedInput && bufferedInput.data.length + chunk.length <= 65536) bufferedInput.data += chunk;
        else {
          bufferedInput = { type: "input", data: chunk };
          enqueue(bufferedInput);
        }
      }
    },
    resize(cols: number, rows: number) {
      bufferedInput = null;
      enqueue({ type: "resize", cols, rows });
    },
    stop() { stopped = true; bufferedInput = null; return pending; },
  };
}

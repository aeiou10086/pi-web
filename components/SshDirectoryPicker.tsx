import { useEffect, useRef, useState } from "react";
import type { Translate } from "@/lib/i18n/types";
import { errorMessage } from "@/lib/errors";
import { readJsonOrThrow } from "@/lib/fetch-json";
import type { RemoteWorkspace } from "@/lib/remote-workspace";
import { sshTarget } from "@/lib/ssh-project";

interface Endpoint {
  key: string;
  alias?: string;
  sshCommand?: string;
  remoteCwd?: string;
  deletable: boolean;
}
interface Listing {
  path: string;
  parentPath: string | null;
  directories: { name: string; path: string }[];
}

const endpointsUrl = "/api/remote/endpoints";
const empty = { alias: "", host: "", port: "", username: "", identityFile: "" };

export function SshDirectoryPicker({ onSelect, t }: { onSelect: (target: ReturnType<typeof sshTarget>) => void; t: Translate }) {
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [endpoint, setEndpoint] = useState<Endpoint | null>(null);
  const [manual, setManual] = useState(empty);
  const [cwd, setCwd] = useState("~");
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const formRef = useRef<HTMLFormElement>(null);
  const pending = useRef<AbortController | null>(null);

  // One request at a time. Leaving SSH (including Cancel) invalidates even a
  // validation whose response has already reached the browser.
  async function request(run: (signal: AbortSignal) => Promise<void>) {
    if (pending.current) return;
    // Disabled fields lose focus. Keep Escape in the dialog while waiting.
    formRef.current?.focus();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    try {
      await run(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      if (!controller.signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  async function load(signal: AbortSignal) {
    const data = await readJsonOrThrow<{ endpoints: Endpoint[] }>(await fetch(endpointsUrl, { signal }));
    if (!signal.aborted) setEndpoints(data.endpoints);
  }
  useEffect(() => {
    void request(load);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, []);

  function select(next: Endpoint | null) {
    setEndpoint(next);
    setCwd(next?.remoteCwd || "~");
    setListing(null);
    setError("");
  }

  const ready = endpoint ? Boolean(endpoint.sshCommand) : Boolean(manual.alias.trim() || manual.host.trim());
  function open(action: "browse" | "validate", path = cwd) {
    if (!ready || busy) return;
    void request(async (signal) => {
      const destination = endpoint ? { command: endpoint.sshCommand } : {
        ...manual, port: manual.port ? Number(manual.port) : undefined,
      };
      const response = await fetch(`/api/remote/${action}`, {
        method: "POST", signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...destination, [action === "browse" ? "path" : "cwd"]: path.trim() || "~" }),
      });
      if (action === "browse") {
        const result = await readJsonOrThrow<Listing>(response);
        if (signal.aborted) return;
        setCwd(result.path);
        setListing(result);
      } else {
        const { remote } = await readJsonOrThrow<{ remote: RemoteWorkspace }>(response);
        if (!signal.aborted) onSelect(sshTarget(remote));
      }
    });
  }

  return (
    <form ref={formRef} tabIndex={-1} className="ssh-picker" onSubmit={(event) => { event.preventDefault(); open("validate"); }}>
      <fieldset disabled={busy}>
        <select aria-label={t("directoryPicker.sshEndpoint")} value={endpoint ? endpoints.indexOf(endpoint) : -1}
          onChange={(event) => select(endpoints[Number(event.target.value)] ?? null)}>
          <option value={-1}>{t("directoryPicker.sshManual")}</option>
          {endpoints.map((item, i) => (
            <option key={i} value={i}>{item.alias ? `${item.alias} · ` : ""}{item.key} {item.remoteCwd}</option>
          ))}
        </select>
        {endpoint ? <>
          <strong>{endpoint.key}</strong>
          {!endpoint.sshCommand && <div role="alert">{t("directoryPicker.sshManual")}</div>}
          {endpoint.deletable && <button type="button" onClick={() => void request(async (signal) => {
            await readJsonOrThrow(await fetch(`${endpointsUrl}?key=${encodeURIComponent(endpoint.key)}`, { method: "DELETE", signal }));
            if (signal.aborted) return;
            select(null);
            setEndpoints([]);
            await load(signal);
          })}>{t("directoryPicker.sshForget")}</button>}
        </> : <div className="ssh-fields">
          {(["alias", "host", "username", "port", "identityFile"] as const).map((key) => (
            <label key={key}>{t(`directoryPicker.${key}`)}
              <input value={manual[key]} autoCapitalize="none" autoComplete="off" spellCheck={false}
                {...(key === "port" ? { type: "number", min: 1, max: 65535 } : {})}
                onChange={(event) => {
                  const next = { ...manual, [key]: event.target.value };
                  if (key === "alias") next.host = "";
                  if (key === "host") next.alias = "";
                  setManual(next);
                  setListing(null);
                }} />
            </label>
          ))}
        </div>}
        <label>SSH · {t("directoryPicker.directoryPath")}
          <input value={cwd} placeholder="~" autoCapitalize="none" spellCheck={false}
            onChange={(event) => { setCwd(event.target.value); setListing(null); }} />
        </label>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" disabled={!listing?.parentPath} aria-label={t("directoryPicker.goToParent")}
            onClick={() => listing?.parentPath && open("browse", listing.parentPath)}>↑</button>
          <button type="button" disabled={!ready} onClick={() => open("browse")}>{t("directoryPicker.go")}</button>
          <button type="submit" disabled={!ready}>SSH · {t("directoryPicker.selectThisFolder")}</button>
        </div>
        {busy && <div role="status">{t("i18n.checking")}</div>}
        {error && <div role="alert">{error}</div>}
        {listing && !listing.directories.length && t("directoryPicker.noSubdirectories")}
        {listing?.directories.map((dir) => <button key={dir.path} type="button" onClick={() => open("browse", dir.path)}>{dir.name}/</button>)}
      </fieldset>
    </form>
  );
}

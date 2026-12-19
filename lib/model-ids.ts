import { isRecord } from "./is-record";

/** Test, Save and scope repair must all use the same upstream id. */
export function modelIdForRequest(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Model identity is scoped to a provider, regardless of API overrides. */
export function findModelIdIssue(config: { providers?: unknown }) {
  if (!isRecord(config.providers)) return null;
  for (const [providerName, provider] of Object.entries(config.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    const seen = new Set<string>();
    for (const model of provider.models) {
      const id = modelIdForRequest(isRecord(model) ? model.id : undefined);
      if (!id) return { type: "missing" as const, providerName };
      if (seen.has(id)) return { type: "duplicate" as const, providerName, id };
      seen.add(id);
    }
  }
  return null;
}

/** Trim the private save copy, never the live draft. Returns whether an id changed. */
export function trimModelIds(config: { providers?: unknown }): boolean {
  if (!isRecord(config.providers)) return false;
  let changed = false;
  for (const provider of Object.values(config.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!isRecord(model) || typeof model.id !== "string") continue;
      const id = modelIdForRequest(model.id);
      if (id !== model.id) {
        model.id = id;
        changed = true;
      }
    }
  }
  return changed;
}

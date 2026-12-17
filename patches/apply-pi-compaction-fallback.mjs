// Reapply from the staging checkout after dependency installation. Preflight the
// installed copy before writing; do not follow shared modules into another tree.
// Applies on top of apply-pi-chat-finish-error.mjs (same agent-session.js).
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const target = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js');
const version = JSON.parse(readFileSync(join(root, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8')).version;
const hash = text => createHash('sha256').update(text).digest('hex');
const BEFORE = 'cdf498767a8a88cb8028997572cd36087659ad39c77f11f1ace71c36685f644b';
const AFTER = '8ce47a111999146a10bd1269d9051edb8ff385ed385f51cc22949a6d2ba78a06';

if (version !== '0.87.1') throw new Error('Pi version changed; review the summarization-fallback patch before applying.');
if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) {
  throw new Error('Refusing a shared/external dependency path.');
}
const original = readFileSync(target, 'utf8');
if (hash(original) === AFTER) {
  console.log('Summarization fallback patch already applied.');
  process.exit(0);
}
if (hash(original) !== BEFORE) throw new Error('Unexpected Pi source; run apply-pi-chat-finish-error.mjs first, or review local changes.');

const edits = [
  [
    `import { clampThinkingLevel, cleanupSessionResources, getSupportedThinkingLevels, isContextOverflow, isRecoverableLength, isRetryableAssistantError, modelsAreEqual, resetApiProviders, streamSimple, } from "@earendil-works/pi-ai/compat";`,
    `import { clampThinkingLevel, cleanupSessionResources, completeSimple, getSupportedThinkingLevels, isContextOverflow, isRecoverableLength, isRetryableAssistantError, modelsAreEqual, resetApiProviders, streamSimple, } from "@earendil-works/pi-ai/compat";`,
  ],
  [
    `function withoutDeletedHeaders(headers) {
    return headers
        ? Object.fromEntries(Object.entries(headers).filter((entry) => entry[1] !== null))
        : undefined;
}`,
    `function withoutDeletedHeaders(headers) {
    return headers
        ? Object.fromEntries(Object.entries(headers).filter((entry) => entry[1] !== null))
        : undefined;
}
const SUMMARIZATION_FALLBACK_MODEL = (() => {
    const raw = process.env.PI_SUMMARIZATION_FALLBACK_MODEL;
    if (raw && raw.includes("/")) {
        const [provider, ...rest] = raw.split("/");
        if (provider && rest.length > 0)
            return { provider, modelId: rest.join("/") };
    }
    return { provider: "glm-gateway", modelId: "deepseek-v4-flash" };
})();
const SUMMARIZATION_PROBE_TIMEOUT_MS = 15_000;`,
  ],
  [
    `    async _getSummarizationRequestAuth(model, signal) {
        if (this.agent.streamFunction === streamSimple) {
            return this._getRequiredRequestAuth(model, signal);
        }`,
    `    async _getSummarizationRequestAuth(model, signal) {
        const fallback = await this._trySummarizationFallbackModel(signal);
        if (fallback)
            return fallback;
        if (this.agent.streamFunction === streamSimple) {
            return this._getRequiredRequestAuth(model, signal);
        }`,
  ],
  [
    `            if (signal?.aborted)
                throw error;
            return { model };
        }
    }`,
    `            if (signal?.aborted)
                throw error;
            return { model };
        }
    }
    /**
     * Try the cheap fallback model (default glm-gateway/deepseek-v4-flash) for
     * summarization before falling back to the session model. A one-shot "say hi"
     * probe confirms the model and its credentials are actually usable.
     */
    async _trySummarizationFallbackModel(signal) {
        const { provider, modelId } = SUMMARIZATION_FALLBACK_MODEL;
        const candidate = this._modelRuntime.getModel(provider, modelId);
        if (!candidate)
            return null;
        if (this.model && candidate.provider === this.model.provider && candidate.id === this.model.id)
            return null;
        let auth;
        try {
            auth = await this._modelRuntime.getAuth(candidate, { signal });
        }
        catch {
            return null;
        }
        if (!auth || (!auth.auth.apiKey && !auth.auth.headers))
            return null;
        const requestModel = auth.auth.baseUrl ? { ...candidate, baseUrl: auth.auth.baseUrl } : candidate;
        const apiKey = auth.auth.apiKey;
        const headers = withoutDeletedHeaders(auth.auth.headers);
        const env = auth.env;
        const ok = await this._probeSummarizationFallback(candidate, { apiKey, headers, env }, signal);
        if (!ok)
            return null;
        return { model: requestModel, apiKey, headers, env };
    }
    /**
     * A cheap liveness probe for the fallback model. Any error, abort, timeout,
     * or non-clean stop means the fallback is not usable.
     */
    async _probeSummarizationFallback(model, auth, signal) {
        const probeSignal = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(SUMMARIZATION_PROBE_TIMEOUT_MS)])
            : AbortSignal.timeout(SUMMARIZATION_PROBE_TIMEOUT_MS);
        try {
            const response = await completeSimple(model, {
                messages: [{ role: "user", content: "say hi", timestamp: Date.now() }],
            }, {
                apiKey: auth.apiKey,
                headers: auth.headers,
                env: auth.env,
                maxTokens: 512,
                maxRetries: 0,
                cacheRetention: "none",
                timeoutMs: SUMMARIZATION_PROBE_TIMEOUT_MS,
                signal: probeSignal,
            });
            return response.stopReason === "stop" && !response.errorMessage;
        }
        catch {
            return false;
        }
    }`,
  ],
];

let updated = original;
for (const [from, to] of edits) {
  if (updated.split(from).length !== 2) throw new Error(`Non-unique patch context in agent-session.js: ${from.slice(0, 60)}...`);
  updated = updated.replace(from, () => to);
}
if (hash(updated) !== AFTER) throw new Error(`Patch verification failed; no files changed (${hash(updated)}).`);
writeFileSync(target, updated);
console.log('Summarization fallback patch applied. Restart the tested service to load it.');

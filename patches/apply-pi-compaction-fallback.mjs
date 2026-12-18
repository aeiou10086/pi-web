import { apply } from "./pi-sdk-patch.mjs";

apply("pi-coding-agent", [{
  file: "core/agent-session.js",
  before: "a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f",
  after: "e014ba17468185a357cad5a04fb5ce0a36e5d5c161be8c2768d5836103adb4d3",
  withRateLimit: "58b2d61f9be6cd43a4324e56209a72b89674abd3c023e906d6faba7d489deab8",
  withChat: { before: "e9fca92fad97ce4b5e880c94fe067d4e08b2d78033dea201679fd2eb60df0a1d", after: "00f561c0bf396ad3ae7d532a55b677f0602c04d00c3aab88940ec2f1ce1bc3f9" },
  edits: [
    [
      `import { sleep } from "../utils/sleep.js";`,
      `import { sleep } from "../utils/sleep.js";
import { raceWithAbortSignal } from "../utils/abort.js";
const SUMMARIZATION_PROBE_TIMEOUT_MS = 15_000;`,
    ],
    [
      `    async _getSummarizationRequestAuth(selectedModel, signal) {`,
      `    async _trySummarizationFallbackModel(current, thinkingLevel, signal) {
        try {
            const raw = process.env.PI_SUMMARIZATION_FALLBACK_MODEL?.trim();
            const [, provider, id] = raw?.match(/^([^/]+)\\/(.+)$/) ?? [];
            const candidate = this._modelRuntime.getModel(provider ?? "glm-gateway", id ?? "deepseek-v4-flash");
            if (!candidate || isVirtualModel(candidate) || modelsAreEqual(candidate, current))
                return null;
            const deadline = AbortSignal.timeout(SUMMARIZATION_PROBE_TIMEOUT_MS);
            const probe = signal ? AbortSignal.any([signal, deadline]) : deadline;
            // ModelRuntime resolves auth itself, including OAuth (#11520). Never
            // turn its credentials into an explicit key for the probe or summary.
            const request = runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime
                ? { model: candidate }
                : await raceWithAbortSignal(this._getRequiredRequestAuth(candidate, probe), probe);
            probe.throwIfAborted();
            const { model, ...auth } = request;
            const response = await raceWithAbortSignal(this._probeSummarizationFallback(model, auth, probe), probe);
            if (probe.aborted || response.stopReason !== "stop" || response.errorMessage)
                return null;
            return { ...request, thinkingLevel: clampThinkingLevel(model, thinkingLevel) };
        }
        catch {
            signal?.throwIfAborted();
            return null;
        }
    }
    async _probeSummarizationFallback(model, auth, signal) {
        const stream = await this.agent.streamFunction(model, {
            messages: [{ role: "user", content: "say hi", timestamp: Date.now() }],
        }, {
            ...auth, maxTokens: 512, maxRetries: 0, cacheRetention: "none",
            timeoutMs: SUMMARIZATION_PROBE_TIMEOUT_MS, signal,
        });
        return stream.result();
    }
    async _getSummarizationRequestAuth(selectedModel, signal, preferFallback = true) {
        signal?.throwIfAborted();`,
    ],
    [
      `        if (this.agent.streamFunction === streamSimple) {`,
      `        if (preferFallback) {
            signal?.throwIfAborted();
            const fallback = await this._trySummarizationFallbackModel(model, thinkingLevel, signal);
            signal?.throwIfAborted();
            if (fallback) return fallback;
        }
        if (this.agent.streamFunction === streamSimple) {`,
    ],
    // This newer caller explicitly asks for the current model, not compaction routing.
    [
      `this._getSummarizationRequestAuth(model, options.signal)`,
      `this._getSummarizationRequestAuth(model, options.signal, false)`,
    ],
  ],
}]);

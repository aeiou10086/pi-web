import { apply } from "./pi-sdk-patch.mjs";

// Keep Pi's completion, provider options and retry machinery. The local retry
// ceiling belongs to compaction and branch summaries, not bug reports or chat.
apply("pi-coding-agent", [{
  file: "core/compaction/compaction.js",
  before: "8a2fe48e5d783b1e3f679cf625d1b691db3a17f7c3df3bbd537888b07df08feb",
  after: "422964007efbb9fd819473ccc6342d9a77d1ef9c6c3e6eccfe2115c43127641d",
  edits: [
    [
      `import { completeSimple } from "@earendil-works/pi-ai/compat";`,
      `import { completeSimple } from "@earendil-works/pi-ai/compat";
import { thinkingBudgetForLevel } from "@earendil-works/pi-ai/api/simple-options";`,
    ],
    [
      `function createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId) {
    const options = { signal, apiKey, headers, env, sessionId };`,
      `export function summaryRetryBudget(retry) {
    return retry?.enabled && retry.maxRetries > 2 ? { ...retry, maxRetries: 2 } : retry;
}
function createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId, reserveTokens, fraction) {
    const options = { signal, apiKey, headers, env, sessionId, timeoutMs: 180_000 };
    if (reserveTokens !== undefined) {
        const thinking = model.reasoning && thinkingLevel && thinkingLevel !== "off"
            ? thinkingBudgetForLevel(thinkingLevel) ?? 0 : 0;
        options.maxTokens = Math.min(Math.floor(fraction * reserveTokens) + thinking,
            model.maxTokens > 0 ? model.maxTokens : Infinity);
    }`,
    ],
    [
      `// Unused. Kept for existing callers; summaries use the model's output limit (#9512).`,
      `// Without an explicit reserve, use Pi's model output limit (#9512).`,
      2,
    ],
    [
      `generateSummaryWithUsage(messagesToSummarize, model, undefined,`,
      `generateSummaryWithUsage(messagesToSummarize, model, preparation.settings.reserveTokens,`,
      2,
    ],
    [
      `createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);`,
      `createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId, _reserveTokens, 0.8);`,
    ],
    [
      `generateTurnPrefixSummary(turnPrefixMessages, model,`,
      `generateTurnPrefixSummary(turnPrefixMessages, preparation.settings.reserveTokens, model,`,
    ],
    [
      `function generateTurnPrefixSummary(messages, model,`,
      `function generateTurnPrefixSummary(messages, reserveTokens, model,`,
    ],
    [
      `createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId), streamFn, retry, callbacks);`,
      `createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId, reserveTokens, 0.5), streamFn, summaryRetryBudget(retry), callbacks);`,
    ],
    [
      `completionOptions, streamFn, retry, callbacks);`,
      `completionOptions, streamFn, summaryRetryBudget(retry), callbacks);`,
    ],
  ],
}, {
  file: "core/compaction/branch-summarization.js",
  before: "0d37a11c22f23538ad10c2c27a90bfe343729e1ce6a6d9ffc9c9595150042a8b",
  after: "47ca7e5bdd10a5bf2db858e3cc2ac15580c72ef57c63f2a442a5f8c95753b722",
  edits: [
    [`import { completeSummarization,`, `import { summaryRetryBudget, completeSummarization,`],
    [`requestOptions, streamFn, retry, callbacks);`, `requestOptions, streamFn, summaryRetryBudget(retry), callbacks);`],
  ],
}]);

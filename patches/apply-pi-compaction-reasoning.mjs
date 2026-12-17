// Reapply from the staging checkout after dependency installation. Preflight the
// installed copy before writing; do not follow shared modules into another tree.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const target = join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js');
const version = JSON.parse(readFileSync(join(root, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8')).version;
const hash = text => createHash('sha256').update(text).digest('hex');
const BEFORE = '871f81769ef67a78c63cfc674e09f13097899effe4677f156a3613878c387640';
const AFTER = 'a4e86b91ce103f80715266e4a08878b5468ed326282210091fee3c27f6b6cb76';

if (version !== '0.87.1') throw new Error('Pi version changed; review the compaction patch before applying.');
if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) {
  throw new Error('Refusing a shared/external dependency path.');
}
const original = readFileSync(target, 'utf8');
if (hash(original) === AFTER) {
  console.log('Compaction reasoning patch already applied.');
  process.exit(0);
}
if (hash(original) !== BEFORE) throw new Error('Unexpected Pi source; review local changes instead of overwriting them.');

const edits = [
  [
    `import { computeFileLists, createFileOps, extractFileOpsFromMessage, formatFileOperations, SUMMARIZATION_SYSTEM_PROMPT, serializeConversation, } from "./utils.js";
/**
 * Extract file operations from messages and previous compaction entries.
 */`,
    `import { computeFileLists, createFileOps, extractFileOpsFromMessage, formatFileOperations, SUMMARIZATION_SYSTEM_PROMPT, serializeConversation, } from "./utils.js";

const SUMMARIZATION_THINKING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };
const SUMMARIZATION_REQUEST_TIMEOUT_MS = 180_000;
const SUMMARIZATION_MAX_RETRIES = 2;
/**
 * Reasoning tokens a reasoning model can spend before writing the summary. The
 * main loop already folds this into the request ceiling; summarization must do
 * the same, otherwise a reasoning model hits max_output_tokens mid-thinking and
 * compaction fails (leaving the session pinned at its context ceiling).
 */
function summarizationReasoningBudget(level) {
    const normalized = level === "xhigh" || level === "max" ? "high" : level;
    return SUMMARIZATION_THINKING_BUDGETS[normalized] ?? 0;
}
/**
 * Output ceiling for a standalone summary request: the summary budget plus room
 * for the model's reasoning, capped by the model's own output limit.
 */
function summarizationMaxTokens(model, reserveTokens, fraction, thinkingLevel) {
    const summaryBudget = Math.min(Math.floor(fraction * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY);
    const reasoning = (model.reasoning && thinkingLevel && thinkingLevel !== "off") ? summarizationReasoningBudget(thinkingLevel) : 0;
    return Math.min(summaryBudget + reasoning, model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY);
}
/**
 * Extract file operations from messages and previous compaction entries.
 */`,
  ],
  [
    `    const maxTokens = Math.min(Math.floor(0.8 * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY);`,
    `    const maxTokens = summarizationMaxTokens(model, reserveTokens, 0.8, thinkingLevel);`,
  ],
  [
    `    const maxTokens = Math.min(Math.floor(0.5 * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY); // Smaller budget for turn prefix`,
    `    const maxTokens = summarizationMaxTokens(model, reserveTokens, 0.5, thinkingLevel); // Smaller budget for turn prefix`,
  ],
  [
    `function createSummarizationOptions(model, maxTokens, apiKey, headers, env, signal, thinkingLevel, sessionId) {
    const options = { maxTokens, signal, apiKey, headers, env, sessionId };
    if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
        options.reasoning = thinkingLevel;
    }
    return options;
}`,
    `function createSummarizationOptions(model, maxTokens, apiKey, headers, env, signal, thinkingLevel, sessionId) {
    const options = { maxTokens, signal, apiKey, headers, env, sessionId, timeoutMs: SUMMARIZATION_REQUEST_TIMEOUT_MS };
    if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
        options.reasoning = thinkingLevel;
    }
    return options;
}`,
  ],
  [
    `    const produce = async () => streamFn
        ? (await streamFn(model, context, requestOptions)).result()
        : completeSimple(model, context, requestOptions);
    return retryAssistantCall(produce, retry, requestOptions.signal, callbacks);
}`,
    `    const produce = async () => streamFn
        ? (await streamFn(model, context, requestOptions)).result()
        : completeSimple(model, context, requestOptions);
    // Summarization is a one-off internal request: it must not inherit the session's
    // retry budget (which can be dozens or hundreds of attempts), or a flaky model
    // would hang the whole run for hours inside compaction.
    const summarizationRetry = retry && retry.enabled
        ? { ...retry, maxRetries: Math.min(retry.maxRetries, SUMMARIZATION_MAX_RETRIES) }
        : retry;
    return retryAssistantCall(produce, summarizationRetry, requestOptions.signal, callbacks);
}`,
  ],
];

let updated = original;
for (const [from, to] of edits) {
  if (updated.split(from).length !== 2) throw new Error(`Non-unique patch context in compaction.js: ${from.slice(0, 60)}...`);
  updated = updated.replace(from, () => to);
}
if (hash(updated) !== AFTER) throw new Error(`Patch verification failed; no files changed (${hash(updated)}).`);
writeFileSync(target, updated);
console.log('Compaction reasoning patch applied. Restart the tested service to load it.');

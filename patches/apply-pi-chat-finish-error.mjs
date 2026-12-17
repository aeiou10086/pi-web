// Reapply from the staging checkout after installing dependencies. Preflight every
// copy before touching any file; do not follow shared modules into another tree.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const sdk = 'node_modules/@earendil-works/pi-coding-agent';
const ai = 'node_modules/@earendil-works/pi-ai';
const hash = text => createHash('sha256').update(text).digest('hex');
const plans = [];
function plan(pkg, file, before, after, edits) {
  const path = join(root, pkg, file);
  if (JSON.parse(readFileSync(join(root, pkg, 'package.json'))).version !== '0.87.1' ||
      !realpathSync(path).startsWith(root + sep) || statSync(path).nlink !== 1) {
    throw new Error(`Unreviewed version or shared path: ${path}`);
  }
  let text = readFileSync(path, 'utf8');
  if (hash(text) === after) return;
  if (hash(text) !== before) throw new Error(`Unreviewed source: ${path}`);
  for (const [from, to] of edits) {
    if (text.split(from).length !== 2) throw new Error(`Non-unique patch context: ${path}`);
    text = text.replace(from, () => to);
  }
  if (hash(text) !== after) throw new Error(`Unexpected result for ${file}: ${hash(text)}`);
  plans.push({ path, text });
}

// Some Chat gateways attach errors/refusals to the choice, rather than raising
// a top-level SDK exception. Never mistake those for an unexplained interruption.
const chatEdits = [
  ['let hasFinishReason = false;', 'let hasFinishReason = false;\n            let choiceErrorHint;'],
  ['                if (choice.finish_reason) {', `                if (choice.error != null || choice.delta?.refusal ||
                    (choice.native_finish_reason && choice.native_finish_reason !== "error" && choice.finish_reason === "error")) {
                    // Keep only a bounded machine code, not raw metadata or echoed request content.
                    const reason = choice.error?.code ?? choice.error?.type ??
                        (choice.delta?.refusal ? "refusal" : choice.native_finish_reason);
                    choiceErrorHint = /^[a-zA-Z0-9_.-]{1,64}$/.test(String(reason ?? "")) ? String(reason) : "upstream diagnostic";
                }
                if (choice.finish_reason) {`],
  ['                throw new Error(output.errorMessage || "Provider returned an error stop reason");', `                if (output.rawStopReason === "error" && choiceErrorHint) {
                    output.errorMessage += " (" + choiceErrorHint + ")";
                }
                throw new Error(output.errorMessage || "Provider returned an error stop reason");`],
];
const aiPackages = [ai, `${sdk}/${ai}`].filter(p => existsSync(join(root, p)));
if (!aiPackages.length) throw new Error('No installed pi-ai found');
for (const pkg of aiPackages) {
  plan(pkg, 'dist/api/openai-completions.js', 'a2397cb3114a3d1a05993f6f19671ecbcc85540d8f8c59a233808c717df2682c', 'ae3112fffb423c75ca96855fb8095c9c37046834d6ec49941a8770a4f32a23f7', chatEdits);
}

// AgentSession already knows how to omit a failed attempt, keep tool history,
// back off, cancel and settle the original prompt. Do not send a second prompt.
plan(sdk, 'dist/core/agent-session.js', '5ebfae51db5a900596145159428e7cb57d195af9d54a28f41d4ac8ff1bfd5729', 'cdf498767a8a88cb8028997572cd36087659ad39c77f11f1ace71c36685f644b', [
  ['function estimateMessagesTokens(messages) {', `function isBareChatInterruption(message) {
    return message.api === "openai-completions" && message.stopReason === "error" && message.rawStopReason === "error" &&
        message.errorMessage === "Provider finish_reason: error" && message.content.length > 0 &&
        message.content.every(block => block.type === "text" || block.type === "thinking");
}
function estimateMessagesTokens(messages) {`],
  ['        return isRetryableAssistantError(message);', `        if (message.api === "openai-completions" && message.rawStopReason === "error" &&
            message.errorMessage?.startsWith("Provider finish_reason: error")) {
            return this._retryAttempt === 0 && isBareChatInterruption(message);
        }
        return isRetryableAssistantError(message);`],
  ['        this._retryAttempt++;\n        if (this._retryAttempt > settings.maxRetries) {', `        const maxRetries = isBareChatInterruption(message) ? Math.min(1, settings.maxRetries) : settings.maxRetries;
        this._retryAttempt++;
        if (this._retryAttempt > maxRetries) {`],
  ['            maxAttempts: settings.maxRetries,', '            maxAttempts: maxRetries,'],
]);
for (const { path, text } of plans) writeFileSync(path, text);
console.log(`Chat finish-error recovery verified; ${plans.length} file(s) updated.`);

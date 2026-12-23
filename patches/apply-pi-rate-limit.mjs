// Last in the staging install. Only the classifier sees a redacted help
// link; the persisted error, SDK diagnostics and history remain untouched.
import { apply, replaceOnce, retry } from './pi-patch.mjs';

const throttle = String.raw`const RATE_THROTTLE = /\brate[ _-]?limit(?:ed|_exceeded)?\b|\btoo many requests\b|\b429\b/i;
function rateDelayMs(error) {
    if (!error || !RATE_THROTTLE.test(error)) return 0;
    const hint = /\b(?:try again in|retry after|retry-after:)\s*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|s|minutes?|m)\b/i.exec(error);
    if (!hint) return 0;
    const unit = hint[2].toLowerCase();
    const factor = unit === "ms" || unit.startsWith("milli") ? 1 : unit.startsWith("m") ? 60000 : 1000;
    return Math.ceil(Number(hint[1]) * factor);
}
function rateDiagnostic(message) {
    const text = message.errorMessage;
    if (!RATE_THROTTLE.test(text)) return text;
    // Never restart a partially delivered tool call, or a request which
    // cannot fit even in an empty minute. No new attempts for partial output.
    if (Array.isArray(message.content) && message.content.some(block => block?.type === "toolCall")) return null;
    if (/insufficient[ _-](?:balance|funds|credits?)|(?:balance|credits?|quota) (?:exhausted|depleted|too low)|hard[ _-]limit|payment required|invalid[ _-]api[ _-]key|authentication failed|余额不足/i.test(text)) return null;
    const usage = /\bLimit:?\s+([\d,]+(?:\.\d+)?),\s*Used:?\s+[\d,.]+,\s*Requested:?\s+([\d,]+(?:\.\d+)?)/i.exec(text);
    if (usage && Number(usage[2].replaceAll(",", "")) > Number(usage[1].replaceAll(",", ""))) return null;
    if (!usage || !rateDelayMs(text) || !Array.isArray(message.content) || message.content.length ||
        !/\b(?:TPM|RPM|(?:tokens|requests) per min(?:ute)?)\b/i.test(text)) return text;
    // Strip exactly the known platform link prefix, not an arbitrary suffix
    // that could contain a genuine quota/billing diagnostic.
    return text.replace(/https:\/\/platform\.openai\.com\/(?:account|settings\/organization)\/billing\b/gi, "");
}`;

apply([{
  file: 'utils/retry.js',
  images: [[retry.both, retry.throttle], [retry.bothWithContentFilter, retry.throttleWithContentFilter], [retry.throttleWithContentFilter, retry.throttleWithContentFilter], [retry.poolQuota, retry.poolQuota]],
  transform(text) {
    text = replaceOnce(text, 'export function retryDelayMs(policy, attempt) {',
      `${throttle}\nexport function retryDelayMs(policy, attempt, error) {`);
    text = replaceOnce(text, 'return Math.min(safeDelay, policy.maxAgentDelayMs',
      'return Math.min(Math.max(safeDelay, rateDelayMs(error)), policy.maxAgentDelayMs');
    text = replaceOnce(text, 'const delayMs = retryDelayMs(policy, attempt);',
      'const delayMs = retryDelayMs(policy, attempt, response.errorMessage);');
    return replaceOnce(text, 'const errorMessage = message.errorMessage;\n    if (NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage))',
      'const errorMessage = rateDiagnostic(message);\n    if (!errorMessage || NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage))');
  },
}], [{
  file: 'core/agent-session.js',
  images: [['00f561c0bf396ad3ae7d532a55b677f0602c04d00c3aab88940ec2f1ce1bc3f9', retry.sessionThrottle]],
  transform: text => replaceOnce(text, 'retryDelayMs(settings, this._retryAttempt);',
    'retryDelayMs(settings, this._retryAttempt, message.errorMessage);'),
}]);

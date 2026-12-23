// A pooled gateway can report one upstream account's per-minute Google quota
// as a billing-looking 429; a retry may pick another account. Only an empty,
// explicit RESOURCE_EXHAUSTED generate_content per-minute metric qualifies.
import { apply, replaceOnce, retry } from './pi-patch.mjs';

const helper = `function isPoolQuotaRateLimit(message) {
    if (!Array.isArray(message.content) || message.content.length !== 0) return false;
    const text = message.errorMessage;
    return !/\\binsufficient_quota\\b/i.test(text)
        && /\\bRESOURCE_EXHAUSTED\\b/i.test(text)
        && /Quota exceeded for metric:\\s*\\S*generate_content_[a-z0-9_]+/i.test(text)
        && /\\b(?:tokens|requests) per minute\\b/i.test(text);
}
`;
const anchor = 'export function isRetryableAssistantError(message) {';
const early = `    if (message.stopReason !== "error" || !message.errorMessage)
        return false;
`;
const hintOld = '    const hint = /\\b(?:try again in|retry after|retry-after:)\\s*(\\d+(?:\\.\\d+)?)\\s*(milliseconds?|ms|seconds?|s|minutes?|m)\\b/i.exec(error);';
const hintNew = '    const hint = /\\b(?:try again in|retry (?:after|in)|retry-after:)\\s*(\\d+(?:\\.\\d+)?)\\s*(milliseconds?|ms|seconds?|s|minutes?|m)\\b/i.exec(error);';

apply([{
  file: 'utils/retry.js',
  images: [
    [retry.bothWithContentFilter, retry.poolQuotaNoThrottle],
    [retry.throttleWithContentFilter, retry.poolQuota],
  ],
  transform(text) {
    let updated = replaceOnce(text, anchor, `${helper}${anchor}`);
    updated = replaceOnce(updated, early, `${early}    if (isPoolQuotaRateLimit(message)) return true;\n`);
    if (updated.includes('export function retryDelayMs(policy, attempt, error) {')) {
      updated = replaceOnce(updated, hintOld, hintNew);
    }
    return updated;
  },
}]);

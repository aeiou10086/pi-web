// Put direct openai-completions `finish_reason: content_filter` errors into the
// existing bounded auto-retry classifier. Other native finish-reason policy stays
// in apply-pi-chat-finish-error.mjs.
import { apply, replaceOnce, retry } from './pi-patch.mjs';

const anchor = '    "provider finish_reason: error",';
const addition = `    // An OpenAI-compatible stream that ended with content moderation (\`content_filter\`);
    // gateways may reject one attempt while a retry succeeds. See \`mapStopReason\`.
    "provider finish_reason: content_filter",`;

apply([{
  file: 'utils/retry.js',
  images: [
    [retry.both, retry.bothWithContentFilter],
    [retry.throttle, retry.throttleWithContentFilter],
    [retry.poolQuotaNoThrottle, retry.poolQuotaNoThrottle],
    [retry.poolQuota, retry.poolQuota],
  ],
  transform: text => replaceOnce(text, anchor, `${anchor}\n${addition}`),
}]);

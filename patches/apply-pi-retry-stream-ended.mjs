// Literal local-reference substitution only. No new error detection or retry loop.
import { apply, replaceOnce, retry } from './pi-patch.mjs';

apply([{
  file: 'utils/retry.js',
  images: [[retry.throttle, retry.throttle], [retry.base, retry.ended], [retry.encrypted, retry.both], [retry.bothWithContentFilter, retry.bothWithContentFilter], [retry.throttleWithContentFilter, retry.throttleWithContentFilter]],
  transform: text => replaceOnce(text, `    "stream ended before message_stop",
    "stream ended before a terminal response event",`, '    "stream ended before",'),
}]);

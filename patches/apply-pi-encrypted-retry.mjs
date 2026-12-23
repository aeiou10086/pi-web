// Only the four local-reference classifier entries, not the request-layer matcher.
import { apply, replaceOnce, retry } from './pi-patch.mjs';

const anchor = '    "http2 request did not get a response",';
apply([{
  file: 'utils/retry.js',
  images: [[retry.throttle, retry.throttle], [retry.base, retry.encrypted], [retry.ended, retry.both], [retry.bothWithContentFilter, retry.bothWithContentFilter], [retry.throttleWithContentFilter, retry.throttleWithContentFilter], [retry.poolQuotaNoThrottle, retry.poolQuotaNoThrottle], [retry.poolQuota, retry.poolQuota]],
  transform: text => replaceOnce(text, anchor, String.raw`${anchor}
    "\\binvalid_encrypted_content\\b",
    "encrypted content for item [^\\r\\n]*could not be verified",
    "encrypted content could not be verified",
    "encrypted content could not be decrypted or parsed",`),
}]);

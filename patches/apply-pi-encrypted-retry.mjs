// Reapply in the current staging source directory after dependency installation.
// Preflight all installed copies before writing. No downloads or setting changes.
import { existsSync, readFileSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, sep } from 'node:path';
import { createHash } from 'node:crypto';
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const packages = [
  'node_modules/@earendil-works/pi-ai',
  'node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai',
].filter(p => existsSync(join(root, p)));
if (!packages.length) throw new Error('Pi dependency is not installed.');
const hash = value => createHash('sha256').update(value).digest('hex');
const before = "292e2a6654fdd48d6f020eedb2084a70b3ccceb289c37c65ad2d41c45dc664dc", after = "8518b22c663ce3cbea9bc8c016e5b912dc9818fb18118512fa8aca3ebd539715";
// apply-pi-retry-stream-ended.mjs patches on top of this file; treat its result as
// "already applied" so rerunning the documented order stays idempotent.
const afterWithStreamEnded = "7eced0e6a1c1be5f7114381233916985ad68ff70557fcf4a4b7c3c199c824aa5";
const plans = packages.map(pkg => {
  const target = join(root, pkg, 'dist/utils/retry.js');
  const version = JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8')).version;
  if (version !== '0.87.1') throw new Error('Pi version changed; review the retry patch before applying.');
  if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) throw new Error('Refusing a shared/external dependency path.');
  const original = readFileSync(target, 'utf8');
  if (hash(original) === after || hash(original) === afterWithStreamEnded) return null;
  if (hash(original) !== before) throw new Error('Unexpected Pi source; review local changes instead of overwriting them.');
  const updated = original.replace("    \"http2 request did not get a response\",\n    // Provider-requested retry delay cap failures", "    \"http2 request did not get a response\",\n    // Some Responses gateways reject replayed reasoning ciphertext on an upstream\n    // route. Use the existing bounded/abortable retry policy, not all HTTP 400s.\n    // Keep history and opaque signatures intact; persistent rejection still fails\n    // after the configured budget instead of silently dropping model context.\n    \"\\\\binvalid_encrypted_content\\\\b\",\n    \"encrypted content for item [^\\\\r\\\\n]*could not be verified\",\n    \"encrypted content could not be verified\",\n    \"encrypted content could not be decrypted or parsed\",\n    // Provider-requested retry delay cap failures");
  if (hash(updated) !== after) throw new Error('Patch verification failed; no files changed.');
  return { target, updated };
});
for (const plan of plans) if (plan) writeFileSync(plan.target, plan.updated);
console.log(`Encrypted-content retry patch: ${packages.length} copies verified, ${plans.filter(Boolean).length} updated. Restart only the tested service to load changes.`);

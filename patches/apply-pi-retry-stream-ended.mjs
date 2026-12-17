// Reapply after dependency installation, on top of apply-pi-encrypted-retry.mjs.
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
const before = "8518b22c663ce3cbea9bc8c016e5b912dc9818fb18118512fa8aca3ebd539715";
const after = "7eced0e6a1c1be5f7114381233916985ad68ff70557fcf4a4b7c3c199c824aa5";
const plans = packages.map(pkg => {
  const target = join(root, pkg, 'dist/utils/retry.js');
  const version = JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8')).version;
  if (version !== '0.87.1') throw new Error('Pi version changed; review the retry patch before applying.');
  if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) throw new Error('Refusing a shared/external dependency path.');
  const original = readFileSync(target, 'utf8');
  if (hash(original) === after) return null;
  if (hash(original) !== before) throw new Error('Unexpected Pi source; run apply-pi-encrypted-retry.mjs first, or review local changes.');
  const updated = original.replace(
    '    "ended without",\n    "stream ended before message_stop",\n    "stream ended before a terminal response event",\n',
    '    "ended without",\n    // Premature upstream stream endings. Covers Anthropic "stream ended before\n    // message_stop" and gateway wording like "Upstream stream ended before the\n    // terminal event".\n    "stream ended before",\n',
  );
  if (hash(updated) !== after) throw new Error('Patch verification failed; no files changed.');
  return { target, updated };
});
for (const plan of plans) if (plan) writeFileSync(plan.target, plan.updated);
console.log(`Stream-ended retry patch: ${packages.length} copies verified, ${plans.filter(Boolean).length} updated. Restart only the tested service to load changes.`);

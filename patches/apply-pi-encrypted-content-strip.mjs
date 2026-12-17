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
const before = '3e95145f94ac2a255d1adc0ae65cf02c2e6d479f7a2dbf5c466db21885c29ec6';
const after = '5bf112ae72ba0df84b269fa6e27a5a3f1aad6643120b23e38cfa5db5936db3fe';

const OLD_SEND = `            const { data: openaiStream, response } = await retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {
                maxRetries: options?.maxRetries,
                maxRetryDelayMs: options?.maxRetryDelayMs,
                signal: options?.signal,
            });`;
const NEW_SEND = `            const sendRequest = () => retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {
                maxRetries: options?.maxRetries,
                maxRetryDelayMs: options?.maxRetryDelayMs,
                signal: options?.signal,
            });
            let sendResult;
            try {
                sendResult = await sendRequest();
            }
            catch (error) {
                // A stateless Responses gateway can reject replayed reasoning ciphertext when a
                // retry lands on a different upstream (invalid_encrypted_content). Dropping the
                // ciphertext keeps the item ids and summaries, so tool-call pairing still holds
                // and the request succeeds; only fall back after a rejection is observed.
                const strippedParams = isInvalidEncryptedContentError(error) ? stripEncryptedReasoningItems(params) : undefined;
                if (!strippedParams)
                    throw error;
                console.warn(\`[pi-ai] \${model.provider} rejected replayed encrypted reasoning; retrying once without ciphertext\`);
                params = strippedParams;
                sendResult = await sendRequest();
            }
            const { data: openaiStream, response } = sendResult;`;

const APPEND = `
/** True when a Responses gateway rejected replayed reasoning ciphertext. */
function isInvalidEncryptedContentError(error) {
    const body = typeof error?.error === "object" && error.error !== null ? JSON.stringify(error.error) : "";
    const text = \`\${error?.message ?? ""} \${body}\`;
    return /invalid_encrypted_content|encrypted content for item [^\\n]*could not be verified|encrypted content could not be verified|encrypted content could not be decrypted or parsed/i.test(text);
}
/**
 * Drops replayed reasoning ciphertext while keeping reasoning ids and summaries, so a
 * stateless gateway can accept the turn without breaking function_call pairing.
 * Returns undefined when there is nothing to strip.
 */
export function stripEncryptedReasoningItems(params) {
    if (!Array.isArray(params?.input))
        return undefined;
    let changed = false;
    const input = params.input.map((item) => {
        if (item && item.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0) {
            changed = true;
            const { encrypted_content: _encryptedContent, ...rest } = item;
            return rest;
        }
        return item;
    });
    return changed ? { ...params, input } : undefined;
}
`;

const plans = packages.map(pkg => {
  const target = join(root, pkg, 'dist/api/openai-responses.js');
  const version = JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8')).version;
  if (version !== '0.87.1') throw new Error('Pi version changed; review the encrypted-content strip patch before applying.');
  if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) throw new Error('Refusing a shared/external dependency path.');
  const original = readFileSync(target, 'utf8');
  if (hash(original) === after) return null;
  if (hash(original) !== before) throw new Error('Unexpected Pi source; review local changes instead of overwriting them.');
  if (!original.includes(OLD_SEND)) throw new Error('Responses request anchor not found; review the patch.');
  const updated = original.replace(OLD_SEND, NEW_SEND) + APPEND;
  if (hash(updated) !== after) throw new Error('Patch verification failed; no files changed.');
  return { target, updated };
});
for (const plan of plans) if (plan) writeFileSync(plan.target, plan.updated);
console.log(`Encrypted-content strip patch: ${packages.length} copies verified, ${plans.filter(Boolean).length} updated. Restart the tested service to load changes.`);

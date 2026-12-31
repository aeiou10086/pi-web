// Scope OpenAI prompt_cache_key by model id so switching models within one
// session (e.g. gpt-6.3-astra-azure -> gpt-6.3-astra-openai on a multi-channel
// gateway) does not collide with a sticky channel affinity bound to the old
// model, while keeping stable cache hits for repeated calls on the same model.
import { apply, replaceOnce } from './pi-patch.mjs';

const cacheOld = `export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;
export function clampOpenAIPromptCacheKey(key) {
    if (key === undefined)
        return undefined;
    const chars = Array.from(key);
    if (chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH)
        return key;
    return chars.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).join("");
}`;

const cacheNew = `import { createHash } from "node:crypto";
export const OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH = 64;
export function clampOpenAIPromptCacheKey(key, modelId) {
    if (key === undefined)
        return undefined;
    if (typeof modelId === "string" && modelId.length > 0) {
        const suffix = createHash("sha256").update(\`\${key}\\0\${modelId}\`).digest("hex").slice(0, 16);
        const prefixChars = Array.from(key);
        const maxPrefix = OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH - 1 - suffix.length;
        const prefix = prefixChars.length <= maxPrefix ? key : prefixChars.slice(0, maxPrefix).join("");
        return \`\${prefix}:\${suffix}\`;
    }
    const chars = Array.from(key);
    if (chars.length <= OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH)
        return key;
    return chars.slice(0, OPENAI_PROMPT_CACHE_KEY_MAX_LENGTH).join("");
}`;

apply([
  {
    file: 'api/openai-prompt-cache.js',
    images: [['cdb4c30de4e8918994e18556529077ee5d952db0d6960bb299a76f6d8d139d2a', '5375776138e16c4487889c1be1f7d1cc05980b9c2199b54cd2e411d57ad06d51']],
    transform: text => replaceOnce(text, cacheOld, cacheNew),
  },
  {
    file: 'api/openai-responses.js',
    images: [
      ['14abe6fe44bc6b40268c44c6d7372ae46bb23662db95be8b28d3d0cb905636dd', '0df1385116668f9633fcb74717c0ae758279e22eee81a5153f543032539df49c'],
      ['4ab1a1762a480bc37942511c711c9340aa0db4d46ed1bde47c00ba98e7b00623', '3ab2b07c76a1ca32c57db0ad6d4e9032fd84e9291bda9065455a84897dacafe0'],
    ],
    transform: text => replaceOnce(
      text,
      'prompt_cache_key: sendPromptCacheKey ? clampOpenAIPromptCacheKey(options?.sessionId) : undefined,',
      'prompt_cache_key: sendPromptCacheKey ? clampOpenAIPromptCacheKey(options?.sessionId, model.id) : undefined,',
    ),
  },
  {
    file: 'api/openai-completions.js',
    images: [
      ['528d9347477e0362545abf35a84a59bb8f5e74d3627011564f77b67f28c12a1c', 'dacddcc2217bb17bd04469ccb782a23526f472dbda8a6a665cf1ddcf0da6a9b7'],
      ['be62b377420fe8fec2fe30065ec492ff6ce2f78cc2a65faec0178596cee78da6', '50fefa0481a21460a1a807c40b1b611d579c69fb50646ece7ccc28015014d51e'],
    ],
    transform: text => replaceOnce(
      text,
      '? clampOpenAIPromptCacheKey(options?.sessionId)',
      '? clampOpenAIPromptCacheKey(options?.sessionId, model.id)',
    ),
  },
  {
    file: 'api/azure-openai-responses.js',
    images: [['f866fd3d3dbb17ade00c0708214e6276e2625840ac6d67dfd4c0dca7b15489bf', 'ac721091092f870350dfe9b8394260d3a164a899d40bbe11751224ed90015fb4']],
    transform: text => replaceOnce(
      text,
      'prompt_cache_key: model.compat?.promptCacheKeyMode === "disabled" ? undefined : clampOpenAIPromptCacheKey(options?.sessionId),',
      'prompt_cache_key: model.compat?.promptCacheKeyMode === "disabled" ? undefined : clampOpenAIPromptCacheKey(options?.sessionId, model.id),',
    ),
  },
]);

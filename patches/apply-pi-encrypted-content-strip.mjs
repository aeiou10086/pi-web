// Only the pre-stream Responses request is in scope. Preserve both SDK retry
// options and 1.10.0's per-attempt response callback, including callback failures.
import { apply, errorBody, pin, replaceOnce } from './pi-patch.mjs';

const provider = pin('utils/provider-retry.js', '98477eb5e02c33d7d46c35ed2b781a76a8f77093c4805eae59ee947cb0c388ca');
const shared = pin('api/openai-responses-shared.js', 'b3a84cba157b7284d56ecf1b32d5204076d93e41668a7f05a747d069bbff9e43');
const request = `            const { data: openaiStream, response } = await retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {
                maxRetries: options?.maxRetries,
                maxRetryDelayMs: options?.maxRetryDelayMs,
                signal: options?.signal,
                onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),
            });`;
const replacement = `            let inResponseHook = false;
            const sendRequest = () => retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {
                maxRetries: options?.maxRetries,
                maxRetryDelayMs: options?.maxRetryDelayMs,
                signal: options?.signal,
                onErrorResponse: async (errorResponse) => {
                    inResponseHook = true;
                    await options?.onResponse?.(errorResponse, model);
                    inResponseHook = false;
                },
            });
            let sendResult;
            try {
                sendResult = await sendRequest();
            }
            catch (error) {
                if (inResponseHook || options?.signal?.aborted || !isInvalidEncryptedContentError(error))
                    throw error;
                const strippedParams = stripEncryptedReasoningItems(params);
                if (!strippedParams)
                    throw error;
                console.warn(\`[pi-ai] \${model.provider} rejected replayed encrypted reasoning; retrying once without ciphertext\`);
                params = strippedParams;
                sendResult = await sendRequest();
            }
            const { data: openaiStream, response } = sendResult;`;

// Deliberately different from the word-bounded *assistant* classifier in
// local-reference. Keep the request predicate and immutable projection intact.
const helpers = `
function isInvalidEncryptedContentError(error) {
    const body = typeof error?.error === "object" && error.error !== null ? JSON.stringify(error.error) : "";
    const text = \`\${error?.message ?? ""} \${body}\`;
    return /invalid_encrypted_content|encrypted content for item [^\\n]*could not be verified|encrypted content could not be verified|encrypted content could not be decrypted or parsed/i.test(text);
}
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

apply([{
  file: 'api/openai-responses.js',
  images: [
    ['14abe6fe44bc6b40268c44c6d7372ae46bb23662db95be8b28d3d0cb905636dd', '4ab1a1762a480bc37942511c711c9340aa0db4d46ed1bde47c00ba98e7b00623'],
    ['0df1385116668f9633fcb74717c0ae758279e22eee81a5153f543032539df49c', '3ab2b07c76a1ca32c57db0ad6d4e9032fd84e9291bda9065455a84897dacafe0'],
  ],
  transform: text => replaceOnce(text, request, replacement) + helpers,
}, provider, shared, errorBody]);

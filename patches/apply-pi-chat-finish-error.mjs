// Port of local-reference's AgentSession exception, not a new shared retry rule.
import { apply, errorBody, pin, replaceOnce, retry } from './pi-patch.mjs';

const native = pin('utils/openrouter-finish-reason.js', '22b107a975b0cf0694a065b3de6da067fa7c939b4104551084026d748c4f9360');
const chat = {
  file: 'api/openai-completions.js',
  images: [
    ['528d9347477e0362545abf35a84a59bb8f5e74d3627011564f77b67f28c12a1c', 'be62b377420fe8fec2fe30065ec492ff6ce2f78cc2a65faec0178596cee78da6'],
    ['dacddcc2217bb17bd04469ccb782a23526f472dbda8a6a665cf1ddcf0da6a9b7', '50fefa0481a21460a1a807c40b1b611d579c69fb50646ece7ccc28015014d51e'],
  ],
  transform(text) {
    text = replaceOnce(text, 'let hasFinishReason = false;', `let hasFinishReason = false;
            let choiceErrorHint;`);
    text = replaceOnce(text, '                if (choice.finish_reason) {', `                if (choice.error != null || choice.delta?.refusal ||
                    (choice.native_finish_reason && choice.native_finish_reason !== "error")) {
                    const reason = choice.error?.code ?? choice.error?.type ??
                        (choice.delta?.refusal ? "refusal" : choice.native_finish_reason);
                    choiceErrorHint = /^[a-zA-Z0-9_.-]{1,64}$/.test(String(reason ?? "")) ? String(reason) : "upstream diagnostic";
                }
                if (choice.finish_reason) {`);
    const fail = '                throw new Error(output.errorMessage || "Provider returned an error stop reason");';
    return replaceOnce(text, fail, `                if (output.rawStopReason === "error" && choiceErrorHint) {
                    output.errorMessage += " (" + choiceErrorHint + ")";
                }
${fail}`);
  },
};

const session = {
  file: 'core/agent-session.js',
  images: [
    [retry.sessionThrottle, retry.sessionThrottle],
    ['a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f', 'e9fca92fad97ce4b5e880c94fe067d4e08b2d78033dea201679fd2eb60df0a1d'],
    ['e014ba17468185a357cad5a04fb5ce0a36e5d5c161be8c2768d5836103adb4d3', '00f561c0bf396ad3ae7d532a55b677f0602c04d00c3aab88940ec2f1ce1bc3f9'],
  ],
  transform(text) {
    const anchor = 'function estimateMessagesTokens(messages) {';
    text = replaceOnce(text, anchor, `function isBareChatInterruption(message) {
    return message.api === "openai-completions" && message.stopReason === "error" && message.rawStopReason === "error" &&
        message.errorMessage === "Provider finish_reason: error" && message.content.length > 0 &&
        message.content.every(block => block.type === "text" || block.type === "thinking");
}
${anchor}`);
    // 1.10.0's classifier now matches this text unconditionally. Keep the exact
    // bare message and the SDK's decorated OpenRouter error.<native> out of it.
    text = replaceOnce(text, '        return isRetryableAssistantError(message);', `        if (message.errorMessage === "Provider finish_reason: error" ||
            (message.api === "openai-completions" && (message.rawStopReason === "error" || message.rawStopReason?.startsWith("error.")) &&
                message.errorMessage?.startsWith("Provider finish_reason: error"))) {
            return this._retryAttempt === 0 && isBareChatInterruption(message);
        }
        return isRetryableAssistantError(message);`);
    text = replaceOnce(text, `        this._retryAttempt++;
        if (this._retryAttempt > settings.maxRetries) {`, `        const maxRetries = isBareChatInterruption(message) ? Math.min(1, settings.maxRetries) : settings.maxRetries;
        this._retryAttempt++;
        if (this._retryAttempt > maxRetries) {`);
    return replaceOnce(text, '            maxAttempts: settings.maxRetries,', '            maxAttempts: maxRetries,');
  },
};

apply([chat, native, errorBody], [session]);

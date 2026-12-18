import { type FeishuAppConfig, isCurrentFeishuConfig } from "./feishu-config";

const MAX_CHUNK_BYTES = 40 * 1024;
const MAX_CHUNKS = 8;
const content = (text: string) => JSON.stringify({ text });
const contentBytes = (text: string) => Buffer.byteLength(content(text));
const partLabel = (index: number, count: number) => `（${index}/${count}）\n`;
const omission = (bytes: number) => `\n\n（内容过长：已省略剩余 ${bytes} 字节）`;

// Measure the actual JSON content field including escapes. Keep the newline in
// the preceding part, and never cut between the halves of a surrogate pair.
function prefixLength(text: string, budget: number): number {
  let low = 0;
  let high = Math.min(text.length, budget);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (contentBytes(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  if (low === text.length) return low;
  if (low && text.charCodeAt(low - 1) >= 0xd800 && text.charCodeAt(low - 1) <= 0xdbff) low--;
  const newline = text.lastIndexOf("\n", low - 1) + 1;
  return newline > low * 0.6 ? newline : low;
}

export function splitForFeishu(text: string): string[] {
  if (!text) return [];
  if (text.length <= MAX_CHUNK_BYTES && contentBytes(text) <= MAX_CHUNK_BYTES) return [text];
  const budget = MAX_CHUNK_BYTES - (contentBytes(partLabel(MAX_CHUNKS, MAX_CHUNKS)) - contentBytes(""));
  const parts: string[] = [];
  while (text) {
    let end = prefixLength(text, budget);
    if (parts.length === MAX_CHUNKS - 1 && end < text.length) {
      const reserved = contentBytes(omission(Buffer.byteLength(text))) - contentBytes("");
      end = prefixLength(text, budget - reserved);
      parts.push(text.slice(0, end) + omission(Buffer.byteLength(text.slice(end))));
      break;
    }
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  return parts.map((part, index) => partLabel(index + 1, parts.length) + part);
}

declare global {
  var __piWebFeishuDelivery: Promise<void> | undefined;
}

// Serialize whole messages, not individual parts: two concurrent completions
// (or a list reply and a completion) must not interleave in the same chat.
export function sendFeishuTextChunked(config: FeishuAppConfig, text: string): Promise<void> {
  const delivery = (globalThis.__piWebFeishuDelivery ?? Promise.resolve()).then(async () => {
    if (!text || !isCurrentFeishuConfig(config)) return;
    const Lark = await import("@larksuiteoapi/node-sdk");
    const client = new Lark.Client({ appId: config.appId, appSecret: config.appSecret });
    for (const part of splitForFeishu(text)) {
      if (!isCurrentFeishuConfig(config)) return;
      const result = await client.im.v1.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: config.chatId, msg_type: "text", content: content(part) },
      });
      if (result.code !== 0) throw new Error("Feishu declined the message");
    }
  });
  globalThis.__piWebFeishuDelivery = delivery.catch(() => {});
  return delivery;
}

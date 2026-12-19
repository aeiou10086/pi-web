import { sendFeishuTextChunked } from "./feishu-client";
import { type FeishuAppConfig, isCurrentFeishuConfig, loadFeishuAppConfig } from "./feishu-config";
import { claimFeishuMessage, listFeishuSessions } from "./feishu-state";
import { listSessionSummaries, readSessionHeader, resolveSessionPath } from "./session-reader";

interface FeishuReceiveEvent {
  sender?: { sender_type?: string };
  message?: { message_id?: string; chat_id?: string; chat_type?: string; message_type?: string; content?: string };
}

const HELP_TEXT = [
  "📖 命令（英文）",
  "list           最近 10 个会话",
  "all            全部会话",
  "<编号> <内容>   发给对应会话，如「3 继续做X」",
  "<编号>         查看该会话",
  "help / ?       本说明",
].join("\n");

const FORMAT_HINT = "⚠️ 请带上会话编号，例如「3 继续做X」。\n发 list 看有哪些会话，发 help 看全部命令。";

function extractText(config: FeishuAppConfig, data: FeishuReceiveEvent) {
  const message = data?.message;
  if (data?.sender?.sender_type !== "user" || message?.chat_type !== "p2p" || message.chat_id !== config.chatId
    || message.message_type !== "text" || typeof message.content !== "string"
    || typeof message.message_id !== "string" || !message.message_id.trim()) return null;
  try {
    const text = JSON.parse(message.content)?.text;
    // Do not strip mentions or arbitrary prefixes: that can turn a stray message into a command.
    if (typeof text === "string" && text.trim()) return { messageId: message.message_id, text: text.trim() };
  } catch {
    // Not a text payload.
  }
  return null;
}

async function liveNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    for (const session of await listSessionSummaries()) {
      if (session.name) names.set(session.id, session.name);
    }
  } catch {
    // Fall back to the title saved at completion.
  }
  return names;
}

async function forward(config: FeishuAppConfig, number: number, sessionId: string, message: string): Promise<void> {
  const { getRpcSession, startRpcSession } = await import("./rpc-manager");
  let session = getRpcSession(sessionId);
  if (!session?.isAlive()) {
    const path = await resolveSessionPath(sessionId);
    if (!path || readSessionHeader(path)?.id !== sessionId || !isCurrentFeishuConfig(config)) throw new Error();
    const opened = await startRpcSession(sessionId, path, undefined);
    if (opened.realSessionId !== sessionId) throw new Error();
    session = opened.session;
  }
  // A stale path, a rebind or a changed registry must not reroute a prompt.
  if (session.sessionId !== sessionId || !session.isAlive() || session.hasSuppressedCompletionNotifications()
    || !listFeishuSessions(config).some((s) => s.number === number && s.sessionId === sessionId)) throw new Error();
  // Admission is serialized inside the wrapper. Even two arrivals that both see
  // idle can start and join one run; the SDK chooses on this single submission.
  await session.send({ type: "prompt", message, streamingBehavior: "steer" });
}

async function handleMessage(config: FeishuAppConfig, event: FeishuReceiveEvent): Promise<void> {
  const input = extractText(config, event);
  if (!input || !claimFeishuMessage(config, input.messageId)) return;
  const text = input.text;
  const reply = (body: string) => sendFeishuTextChunked(config, body);
  if (/^(help|\?)$/i.test(text)) return reply(HELP_TEXT);
  if (/^(list|all)$/i.test(text)) {
    const sessions = listFeishuSessions(config).slice(0, /^list$/i.test(text) ? 10 : undefined);
    if (!sessions.length) return reply("暂无已完成的会话（先在 pi-web 里跑完一个任务）");
    const names = await liveNames();
    const lines = sessions.map((s) => `#${s.number} ${names.get(s.sessionId) ?? s.name}`);
    return reply(`可回复的会话（用「编号 内容」发送，如「${sessions[0].number} 继续」）：\n${lines.join("\n")}\n\n发 all 看全部，发 help 看命令`);
  }

  const match = /^([1-9]\d*)(?:[\s，,]+([^\s，,][\s\S]*))?$/.exec(text);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return reply(FORMAT_HINT);
  const number = Number(match[1]);
  const target = listFeishuSessions(config).find((s) => s.number === number);
  if (!target) return reply(`没有 #${number} 号会话（发 list 看看有哪些）`);
  const body = match[2];
  if (body) {
    try {
      await forward(config, number, target.sessionId, body);
    } catch {
      return reply(`❌ 无法确认是否已转发到 #${number}，请在 pi-web 中核对。`);
    }
  }
  const title = `#${number} ${(await liveNames()).get(target.sessionId) ?? target.name}`;
  return reply(body ? `✅ 已转发到 ${title}` : `${title}\n要发内容请用「${number} 你的指令」`);
}

declare global {
  var __piWebFeishuInboundStarted: boolean | undefined;
}

/** Start at most one WebSocket per Node process, even across Next bundles. */
export async function startFeishuInbound(): Promise<void> {
  if (globalThis.__piWebFeishuInboundStarted) return;
  const config = loadFeishuAppConfig();
  if (!config) return;
  globalThis.__piWebFeishuInboundStarted = true;
  try {
    const Lark = await import("@larksuiteoapi/node-sdk");
    if (!isCurrentFeishuConfig(config)) {
      globalThis.__piWebFeishuInboundStarted = false;
      return;
    }
    const eventDispatcher = new Lark.EventDispatcher({}).register({
      "im.message.receive_v1": (event: FeishuReceiveEvent) => {
        void handleMessage(config, event).catch(() => console.error("[pi-web] Feishu message handling failed"));
      },
    });
    const client = new Lark.WSClient({ appId: config.appId, appSecret: config.appSecret });
    await client.start({ eventDispatcher });
  } catch {
    globalThis.__piWebFeishuInboundStarted = false;
    console.error("[pi-web] Feishu listener failed to start");
  }
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

// No SDK, sockets, agent files, RPC runtime or real process settings in this graph.
const compiled = new Map();
function bridge() {
  const env = { PIWEB_ROLE: "prod" };
  const app = { appId: "app", appSecret: "synthetic", chatId: "oc_operator" };
  const files = new Map([["feishu-app.json", JSON.stringify(app)]]);
  const calls = { starts: 0, reads: 0, sdk: 0, opens: 0, prompts: [], messages: [] };
  const session = {
    sessionId: "one", isAlive: () => true, isRunning: () => false, hasSuppressedCompletionNotifications: () => false,
    send: async (command) => calls.prompts.push({ id: session.sessionId, ...command }),
  };
  const rpc = {
    getRpcSession: () => session,
    startRpcSession: async () => { calls.opens++; return { session, realSessionId: session.sessionId }; },
  };
  const reader = {
    getAgentDir: () => "",
    listSessionSummaries: async () => [{ id: "one", name: "renamed" }],
    resolveSessionPath: async () => "file",
    readSessionHeader: () => ({ id: "one" }),
  };
  let dispatch;
  const sdk = {
    EventDispatcher: class { register(handlers) { return handlers; } },
    WSClient: class {
      async start({ eventDispatcher }) { calls.starts++; dispatch = eventDispatcher["im.message.receive_v1"]; }
    },
    Client: class {
      im = { v1: { message: { create: async ({ params, data }) => {
        assert.equal(params.receive_id_type, "chat_id");
        assert.equal(data.msg_type, "text");
        calls.messages.push({ to: data.receive_id, text: JSON.parse(data.content).text });
        return { code: 0 };
      } } } };
    },
  };
  const modules = new Map(Object.entries({
    "node:crypto": process.getBuiltinModule("node:crypto"),
    "node:fs": { readFileSync(path) {
      calls.reads++;
      if (!files.has(path)) throw Object.assign(new Error(), { code: "ENOENT" });
      return files.get(path);
    } },
    "node:path": { join: (_, path) => path },
    "node:os": { homedir: () => "/synthetic" },
    "./session-reader": reader,
    "./session-ui-state-shared": { SESSION_ID_PATTERN: /^[a-z0-9]+$/ },
    "./atomic-file": { writePrivateFileAtomicSync: (path, body) => files.set(path, body) },
    "./rpc-manager": rpc,
  }));
  const globalThis = {};
  function load(id) {
    if (id === "@larksuiteoapi/node-sdk") { calls.sdk++; return sdk; }
    if (modules.has(id)) return modules.get(id);
    assert.match(id, /^\.\/(?:feishu-[a-z-]+|session-reference(?:-block)?|session-markdown|text-cut)$/);
    if (!compiled.has(id)) {
      compiled.set(id, ts.transpileModule(readFileSync(new URL(`${id}.ts`, import.meta.url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    const exports = {};
    runInNewContext(compiled.get(id), { exports, require: load, globalThis, process: { env }, Buffer, console });
    modules.set(id, exports);
    return exports;
  }
  const start = load("./feishu-inbound").startFeishuInbound;
  const notify = load("./feishu-outbound").sendFeishuCompletionNotification;
  function complete(id = "one", answer = "answer", answerId = "a1") {
    return notify(id, `Task ${id}`, {
      getSessionId: () => id, getCwd: () => "/synthetic/work",
      getBranch: () => [message("user", "question"), message("assistant", answer, answerId)],
    });
  }
  let sequence = 0;
  async function receive(text, fields, sender = { sender_type: "user" }) {
    dispatch({ sender, message: {
      chat_id: app.chatId, chat_type: "p2p", message_type: "text", message_id: `m${++sequence}`,
      content: JSON.stringify({ text }), ...fields,
    } });
    await new Promise((resolve) => setImmediate(resolve));
  }
  const storage = modules.get("./atomic-file");
  return { env, app, files, session, calls, start, complete, receive, rpc, reader, load, sdk, globalThis, storage };
}

function message(role, content, id = "id") {
  return { type: "message", id, message: { role, content } };
}

test("staging, missing role and missing or unbound app never load Lark, even with legacy chatId", async () => {
  const b = bridge();
  b.files.set("feishu-state.json", JSON.stringify({ chatId: "oc_operator", sessions: {}, nextNumber: 1 }));
  for (const role of [undefined, "staging", "production"]) {
    b.env.PIWEB_ROLE = role;
    await b.start();
    await b.complete();
  }
  assert.equal(b.calls.reads, 0);
  b.env.PIWEB_ROLE = "prod";
  for (const raw of [null, "not-json", "{}", '{"appId":"a","appSecret":"s"}', JSON.stringify({ ...b.app, appSecret: " " })]) {
    if (raw) b.files.set("feishu-app.json", raw);
    else b.files.delete("feishu-app.json");
    await b.start();
    await b.complete();
  }
  assert.equal(b.calls.sdk, 0);
  assert.equal(b.calls.starts, 0);
});

test("only a bound p2p user's text with an id can see sessions or issue commands", async () => {
  const b = bridge();
  await Promise.all([b.start(), b.start()]);
  assert.equal(b.calls.starts, 1);
  await b.complete();
  const before = b.files.get("feishu-state.json");
  for (const fields of [{ chat_id: "oc_other" }, { chat_type: "group" }, { chat_type: undefined }, { message_type: "image" },
    { message_type: undefined }, { message_id: "" }, { content: "invalid" }, { content: '{"text":123}' }]) {
    await b.receive("1 do not run", fields);
    await b.receive("list", fields);
  }
  for (const sender_type of ["bot", "app", undefined]) await b.receive("1 do not run", {}, { sender_type });
  assert.equal(b.files.get("feishu-state.json"), before);
  assert.equal(b.calls.messages.length, 1);
  assert.equal(b.calls.prompts.length, 0);
  b.files.delete("feishu-app.json");
  await b.receive("1 revoked");
  await b.complete("two");
  assert.equal(b.calls.messages.length, 1);
  assert.equal(b.calls.prompts.length, 0);
});

test("stable numbers, explicit addressing, rename and durable redelivery suppression", async () => {
  const b = bridge();
  await b.start();
  await Promise.all([b.complete(), b.complete(), b.complete("two")]);
  await b.complete("one", "new", "a2");
  assert.equal(b.calls.messages.length, 3);
  assert.match(b.calls.messages[0].text, /\[1\] Task one[\s\S]*~\/work[\s\S]*𝗤:\nquestion[\s\S]*𝗔:\nanswer/);
  assert.match(b.calls.messages[2].text, /\[1\] Task one/);
  for (const input of ["help", "?", "all", "1", "unknown", "11 absent", "1ab", "1,,", "@_user_1 1 command", "0 no", "1@_all2 go"]) {
    await b.receive(input);
  }
  assert.equal(b.calls.prompts.length, 0);
  await b.receive("list");
  assert.match(b.calls.messages.at(-1).text, /#1 renamed/);
  await Promise.all([b.receive("1，继续\n下一行", { message_id: "retry" }), b.receive("1 duplicate", { message_id: "retry" })]);
  await b.receive("1 duplicate", { message_id: "retry" });
  assert.deepEqual(b.calls.prompts, [{ id: "one", type: "prompt", message: "继续\n下一行", streamingBehavior: "steer" }]);
  assert.ok(b.calls.messages.every(({ to }) => to === "oc_operator"));
  const restarted = bridge();
  restarted.files.set("feishu-state.json", b.files.get("feishu-state.json"));
  await restarted.start();
  await restarted.receive("1 duplicate", { message_id: "retry" });
  assert.equal(restarted.calls.prompts.length, 0);
});

test("two simultaneous arrivals while idle start and join once, even when admission is delayed", async () => {
  const b = bridge();
  await b.start();
  await b.complete();
  const gate = Promise.withResolvers();
  const accepted = [];
  b.session.send = async (command) => {
    b.calls.prompts.push(command.message);
    await gate.promise;
    if (accepted.length && command.streamingBehavior !== "steer") throw new Error("busy");
    accepted.push(command.message);
  };
  await Promise.all([b.receive("1 first"), b.receive("1 second")]);
  assert.deepEqual(b.calls.prompts, ["first", "second"]);
  gate.resolve();
  await b.receive("1 duplicate", { message_id: "m2" });
  assert.deepEqual(accepted, ["first", "second"]);
  assert.equal(b.calls.prompts.length, 2);
  assert.equal(b.calls.messages.filter((m) => m.text.includes("已转发")).length, 2);
});

test("busy forwarding uses one steer, and uncertain RPC failures stay claimed across restart", async () => {
  const b = bridge();
  await b.start();
  await b.complete();
  b.session.isRunning = () => true;
  b.session.send = async (command) => {
    b.calls.prompts.push({ ...command });
    if (!command.streamingBehavior) throw new Error("Agent is already processing");
    if (command.message === "uncertain") throw new Error("ack lost");
  };
  for (const body of ["continue", "uncertain"]) {
    const deliver = () => b.receive(`1 ${body}`, { message_id: body });
    await Promise.all([deliver(), deliver()]);
    await deliver();
  }
  assert.deepEqual(b.calls.prompts, ["continue", "uncertain"].map((message) => ({ type: "prompt", message, streamingBehavior: "steer" })));
  assert.equal(b.calls.messages.length, 3);
  assert.match(b.calls.messages[1].text, /已转发/);
  assert.match(b.calls.messages[2].text, /无法确认/);
  const restarted = bridge();
  restarted.files.set("feishu-state.json", b.files.get("feishu-state.json"));
  await restarted.start();
  await restarted.receive("1 uncertain", { message_id: "uncertain" });
  assert.equal(restarted.calls.prompts.length, 0);
});

test("failed completion delivery is not replayed, even after restart", async () => {
  const b = bridge();
  let attempts = 0;
  b.sdk.Client = class {
    im = { v1: { message: { create: async () => { attempts++; throw new Error("ack lost"); } } } };
  };
  await assert.rejects(b.complete(), /ack lost/);
  await b.complete();
  assert.equal(attempts, 1);
  const restarted = bridge();
  restarted.files.set("feishu-state.json", b.files.get("feishu-state.json"));
  await restarted.complete();
  assert.equal(restarted.calls.messages.length, 0);
  await restarted.complete("one", "next", "a2");
  // A delayed callback for the failed answer must not displace the newer receipt.
  await restarted.complete();
  await restarted.complete("one", "next", "a2");
  assert.equal(restarted.calls.messages.length, 1);
});

function restart(b) {
  const next = bridge();
  for (const [path, body] of b.files) next.files.set(path, body);
  return next;
}

for (const lost of [false, true]) {
  test(`${lost ? "unknown" : "confirmed"} claims survive both former windows, restart and late duplicates`, async () => {
    const b = bridge();
    if (lost) b.sdk.Client = class {
      im = { v1: { message: { create: async () => { throw new Error("lost"); } } } };
    };
    if (lost) await assert.rejects(b.complete(), /lost/);
    else await b.complete();
    const c = restart(b);
    await c.start();
    if (lost) c.session.send = async () => { throw new Error("lost"); };
    await c.receive("1 private input", { message_id: "original" });
    const { claimFeishuMessage } = c.load("./feishu-state");
    for (let i = 0; i < 520; i++) assert(claimFeishuMessage(c.app, `other${i}`));
    for (let i = 0; i < 40; i++) await c.complete("one", "private answer", `other${i}`);
    const d = restart(c);
    await d.start();
    await d.receive("1 private input", { message_id: "original" });
    await d.complete();
    assert.equal(d.calls.prompts.length, 0);
    assert.equal(d.calls.messages.length, 0);
    assert.doesNotMatch([...d.files.values()].join(""), /private input|private answer/);
    await d.receive("1 distinct", { message_id: "fresh" });
    await d.complete("two", "elsewhere", "a1");
    assert.equal(d.calls.prompts.length, 1);
    assert.equal(d.calls.messages.length, 2);
  });
}

test("a bound legacy registry archives old claims, and a failed slot or registry write cannot evict them", async () => {
  const b = bridge();
  // Fill one partition deterministically without thousands of unrelated events.
  const previous = [];
  for (let i = 0; previous.length < 14; i++) {
    const id = `legacy-${i}`;
    if (createHash("sha256").update(JSON.stringify(["one", id])).digest("hex").startsWith("ab")) previous.push(id);
  }
  const legacy = { appId: b.app.appId, chatId: b.app.chatId, nextNumber: 43,
    sessions: { one: { number: 42, name: "old", updatedAt: 1, lastAnswerId: "last",
      previousAnswerIds: [...previous, ...Array.from({ length: 17 }, (_, i) => `before-${i}`)] } },
    recentMessageIds: Array.from({ length: 512 }, (_, i) => `in-${i}`) };
  b.files.set("feishu-state.json", JSON.stringify(legacy));
  const { claimFeishuMessage } = b.load("./feishu-state");
  assert.equal(claimFeishuMessage(b.app, "in-new"), true);
  for (let i = 0; i < 9; i++) await b.complete("one", "answer body", `new-${i}`);
  assert.equal(b.calls.messages.length, 9);
  assert.match(b.calls.messages[0].text, /\[42\]/);
  const committed = b.files.get("feishu-state.json");
  const page = [...b.files.keys()].find((path) => path.startsWith("feishu-receipts-"));
  assert.ok(page);
  const firstPage = b.files.get(page);
  assert.doesNotMatch(firstPage, /legacy-|answer body/);
  const write = b.storage.writePrivateFileAtomicSync;
  for (const fail of ["bucket", "registry"]) {
    b.storage.writePrivateFileAtomicSync = (path, contents) => {
      if ((path === "feishu-state.json") === (fail === "registry")) throw new Error("write failed");
      write(path, contents);
    };
    await assert.rejects(b.complete("one", "unsent", `fail-${fail}`), /write failed/);
    assert.equal(b.calls.messages.length, 9);
    assert.equal(b.files.get("feishu-state.json"), committed);
    assert.equal(b.files.get(page), firstPage);
  }
  const c = restart(b);
  assert.equal(c.load("./feishu-state").claimFeishuMessage(c.app, "in-0"), false);
  for (const id of [...previous, "last", "new-0"]) await c.complete("one", "duplicate", id);
  assert.equal(c.calls.messages.length, 0);
  await c.complete("one", "fresh", "fresh");
  await c.complete("one", "fresh", "fresh2");
  assert.equal(c.calls.messages.length, 2);
  const d = restart(c);
  for (const id of previous) await d.complete("one", "duplicate", id);
  assert.equal(d.calls.messages.length, 0);
  d.files.set(page, "[]");
  await assert.rejects(d.complete("one", "duplicate", previous[0]), /checksum/);
  d.files.delete(page);
  await assert.rejects(d.complete("one", "duplicate", previous[0]), { code: "ENOENT" });
  assert.equal(d.calls.messages.length, 0);
});

test("mismatched, hidden, missing or replaced sessions never receive the prompt", async () => {
  const b = bridge();
  await b.start();
  await b.complete();
  b.session.sessionId = "other";
  await b.receive("1 wrong live");
  b.rpc.getRpcSession = () => undefined;
  await b.receive("1 wrong reopened");
  b.session.sessionId = "one";
  b.session.hasSuppressedCompletionNotifications = () => true;
  await b.receive("1 hidden");
  b.session.hasSuppressedCompletionNotifications = () => false;
  b.reader.readSessionHeader = () => ({ id: "other" });
  await b.receive("1 stale");
  b.reader.readSessionHeader = () => ({ id: "one" });
  await b.receive("1,correct");
  assert.equal(b.calls.opens, 3);
  assert.deepEqual(b.calls.prompts.map((p) => p.message), ["correct"]);
  const state = JSON.parse(b.files.get("feishu-state.json"));
  state.sessions.two = state.sessions.one;
  const damaged = JSON.stringify(state);
  b.files.set("feishu-state.json", damaged);
  await b.receive("1 ambiguous");
  await b.complete("three");
  assert.equal(b.calls.prompts.length, 1);
  assert.equal(b.files.get("feishu-state.json"), damaged);
});

test("a chat-only registry cannot bind itself to an app; explicitly bound numbers are preserved", async () => {
  const b = bridge();
  const registry = { chatId: b.app.chatId, nextNumber: 1, sessions: { one: { number: 1001, name: "one", updatedAt: 1 } } };
  await b.start();
  for (const appId of [undefined, "other"]) {
    const raw = JSON.stringify({ ...registry, appId });
    b.files.set("feishu-state.json", raw);
    await b.receive("1001 hello");
    await b.complete("two");
    assert.equal(b.calls.prompts.length, 0);
    assert.equal(b.calls.messages.length, 0);
    assert.equal(b.files.get("feishu-state.json"), raw);
  }
  b.files.set("feishu-state.json", JSON.stringify({ ...registry, appId: b.app.appId }));
  await b.complete("two");
  assert.match(b.calls.messages[0].text, /\[1002\]/);
  await b.receive("1001 hello");
  assert.equal(b.calls.prompts[0].id, "one");
});

test("Feishu title, preview and Q collapse nested and multiple session quotes, keeping the user's own text", async () => {
  const b = bridge();
  const { buildReferenceBlock } = b.load("./session-reference");
  const quote = (title, markdown) => buildReferenceBlock({ id: "ref", title, path: "/quoted/history.jsonl",
    cwd: "/quoted/project", markdown, messageCount: 1, omittedMessages: 0 }, title);
  const outer = quote("outer", `hidden text\n${quote("inner", "hidden transcript")}\nhidden tail`);
  const branch = [message("user", `${outer}\n\n最初的问题`), message("assistant", "first"),
    message("user", [{ type: "text", text: `请比较\n${outer}` }, { type: "image" },
      { type: "text", text: `${quote("second", "hidden")}\n区别是什么？` }]), message("assistant", "answer")];
  await b.load("./feishu-outbound").sendFeishuCompletionNotification("one", undefined, {
    getSessionId: () => "one", getCwd: () => "/synthetic/work", getBranch: () => branch,
  });
  const [{ text }] = b.calls.messages;
  assert.doesNotMatch(text, /hidden|inner|session-reference|\/quoted/);
  assert.match(text, /\[1\] #outer\n/);
  assert.match(text, /#outer\n\n最初的问题/);
  assert.match(text, /𝗤:\n请比较\n\n#outer\n\n#second\n\n区别是什么？\n/);
  assert.doesNotMatch(b.files.get("feishu-state.json"), /最初的问题|区别是什么|hidden|\/quoted/);
});

test("literal closing tags in a quote cannot expose its tail through title, preview, Q or registry", async () => {
  for (const syntax of ["`<session-reference>body</session-reference>`", "\n</session-reference>\n",
    'literal </session-reference> FROM_QUOTE <session-reference title="example">']) {
    const b = bridge();
    const { buildReferenceBlock } = b.load("./session-reference");
    const quote = buildReferenceBlock({ id: "ref", title: "quote", path: "/quoted/file", messageCount: 2,
      omittedMessages: 0, markdown: `User: ${syntax}\n\nAssistant: FROM_QUOTE /quoted/tail` }, "quote");
    const branch = [message("user", `开头问题\n${quote}\n\nOWN_QUESTION`), message("assistant", "answer")];
    await b.load("./feishu-outbound").sendFeishuCompletionNotification("one", undefined, {
      getSessionId: () => "one", getCwd: () => "/synthetic/work", getBranch: () => branch,
    });
    const [{ text }] = b.calls.messages;
    assert.match(text, /𝗤:\n开头问题[\s\S]*OWN_QUESTION/);
    assert.doesNotMatch(text, /FROM_QUOTE|session-reference|\/quoted|Assistant:/);
    assert.doesNotMatch(b.files.get("feishu-state.json"), /FROM_QUOTE|开头问题|OWN_QUESTION/);
  }
});

test("active branch Q/A excludes thinking, tools, old answers and raw provider errors", () => {
  const { readSessionQA } = bridge().load("./feishu-session-qa");
  const entries = [message("user", "first"), message("assistant", "old"), message("user", "latest")];
  assert.equal(readSessionQA(entries).lastAssistant, "");
  entries.push(message("toolResult", "tool"), message("assistant", [{ type: "thinking", text: "private" }, { type: "text", text: "visible" }]));
  assert.equal(readSessionQA(entries).lastAssistant, "visible");
  entries.push({ type: "message", id: "a", message: { role: "assistant", content: [], errorMessage: "internal" } });
  const qa = readSessionQA(entries);
  assert.equal(qa.failed, true);
  assert.equal(qa.firstPrompt, "first");
  assert.equal(qa.lastUser, "latest");
  assert.equal(qa.lastAssistant, "");
  assert.doesNotMatch(JSON.stringify(qa), /internal/);
});

test("UTF-8 and JSON-escaped chunks fit with labels, preserve newlines and count only omitted bytes", () => {
  const { splitForFeishu } = bridge().load("./feishu-client");
  const max = 40 * 1024;
  const exact = "a".repeat(max - Buffer.byteLength(JSON.stringify({ text: "" })));
  assert.equal(splitForFeishu(exact).length, 1);
  for (const input of [exact + "🙂", "文本🙂".repeat(17000), "a".repeat(35000) + "\n\n" + "b".repeat(8000),
    '"\n\\\t\u0000'.repeat(10000), "🙂中\n".repeat(70000)]) {
    const parts = splitForFeishu(input);
    assert.ok(parts.length > 1 && parts.length <= 8);
    let output = "";
    for (const [i, part] of parts.entries()) {
      const prefix = `（${i + 1}/${parts.length}）\n`;
      assert.ok(part.startsWith(prefix));
      assert.ok(part.isWellFormed());
      assert.ok(Buffer.byteLength(JSON.stringify({ text: part })) <= max);
      output += part.slice(prefix.length);
    }
    const dropped = /\n\n（内容过长：已省略剩余 (\d+) 字节）$/.exec(output);
    if (dropped) {
      assert.equal(parts.length, 8);
      assert.ok(input.startsWith(output.slice(0, dropped.index)));
      assert.equal(Number(dropped[1]), Buffer.byteLength(input.slice(dropped.index)));
    } else assert.equal(output, input);
  }
});

test("concurrent deliveries stay contiguous and stop on failure or changed binding", async () => {
  const b = bridge();
  const send = b.load("./feishu-client").sendFeishuTextChunked;
  await Promise.all([send(b.app, "a".repeat(50000)), send(b.app, "b".repeat(50000))]);
  assert.deepEqual(b.calls.messages.map((m) => m.text.at(-1)), ["a", "a", "b", "b"]);
  let attempts = 0;
  b.sdk.Client = class {
    im = { v1: { message: { create: async () => {
      attempts++;
      if (attempts === 1) return { code: 1 };
      b.files.set("feishu-app.json", JSON.stringify({ ...b.app, chatId: "oc_changed" }));
      return { code: 0 };
    } } } };
  };
  await assert.rejects(send(b.app, "x".repeat(100000)));
  assert.equal(attempts, 1);
  await send(b.app, "z".repeat(100000));
  assert.equal(attempts, 2);
});

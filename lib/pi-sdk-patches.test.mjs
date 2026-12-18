import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync, cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai";

const root = join(import.meta.dirname, "..");
const tmp = join(root, "tmp");
mkdirSync(tmp, { recursive: true });
assert.equal(realpathSync(tmp), tmp);
const work = mkdtempSync(join(tmp, "sdk-patches-"));
after(() => rmSync(work, { recursive: true, force: true }));
const scope = "node_modules/@earendil-works";
const sdk = join(work, scope, "pi-coding-agent");
const core = join(work, scope, "pi-agent-core");
const nested = join(sdk, scope, "pi-agent-core");
const scripts = ["stop-turn-boundary", "compaction-reasoning", "compaction-fallback"];
const script = (name) => `apply-pi-${name}.mjs`;
const load = (pkg, file) => import(pathToFileURL(join(pkg, "dist", file)));

function patch(name, failure) {
  const { status, stderr, stdout } = spawnSync(process.execPath, [join(work, "patches", script(name))], {
    cwd: work, encoding: "utf8",
  });
  if (failure) {
    assert.notEqual(status, 0);
    assert.match(stderr, failure);
  } else {
    assert.equal(status, 0, stderr);
  }
  return stdout;
}

let AgentSession, markRuntimeStreamFunction, generateSummaryWithUsage, generateBranchSummary;
before(async () => {
  delete process.env.PI_SUMMARIZATION_FALLBACK_MODEL;
  mkdirSync(join(work, "patches"));
  for (const file of ["pi-sdk-patch.mjs", ...scripts.map(script)]) {
    copyFileSync(join(root, "patches", file), join(work, "patches", file));
  }
  for (const pkg of ["pi-agent-core", "pi-coding-agent"]) {
    cpSync(join(root, scope, pkg), join(work, scope, pkg), { recursive: true });
  }
  cpSync(core, nested, { recursive: true });
  // Negative cases use only files and links inside the disposable tree.
  const loop = join(core, "dist/agent-loop.js");
  const original = readFileSync(loop);
  const manifest = join(nested, "package.json");
  const json = readFileSync(manifest);
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(json), version: "1.10.1" }));
  patch(scripts[0], /Expected .*1\.10\.0/);
  assert.deepEqual(readFileSync(loop), original);
  writeFileSync(manifest, json);
  const other = join(nested, "dist/agent-loop.js");
  writeFileSync(other, "// drift");
  patch(scripts[0], /Unexpected preimage/);
  assert.deepEqual(readFileSync(loop), original);
  for (const link of [symlinkSync, linkSync]) {
    rmSync(other);
    link(loop, other);
    patch(scripts[0], /Refusing linked/);
  }
  rmSync(other);
  copyFileSync(loop, other);
  const branch = join(sdk, "dist/core/compaction/branch-summarization.js");
  const compaction = join(sdk, "dist/core/compaction/compaction.js");
  const budget = readFileSync(compaction);
  const pristine = readFileSync(branch);
  writeFileSync(branch, "// drift");
  patch(scripts[1], /Unexpected preimage/);
  assert.deepEqual(readFileSync(compaction), budget);
  writeFileSync(branch, pristine);
  for (const name of scripts) {
    patch(name);
    assert.match(patch(name), /0 updated/);
  }
  ({ AgentSession, markRuntimeStreamFunction } = await load(sdk, "core/agent-session.js"));
  ({ generateSummaryWithUsage, generateBranchSummary } = await load(sdk, "core/compaction/index.js"));
});

const current = { provider: "test", id: "main", api: "fake", reasoning: true, maxTokens: 65536, contextWindow: 128000 };
const candidate = { ...current, provider: "glm-gateway", id: "deepseek-v4-flash" };
const user = { role: "user", content: "synthetic", timestamp: 1 };
const reply = {
  role: "assistant", stopReason: "stop", content: [{ type: "text", text: "checkpoint" }],
  usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: {} },
};

for (const [label, pkg] of [["top", core], ["nested", nested]]) {
  test(`${label}: Stop keeps tool results and ends once, without scheduling another turn`, async () => {
    const { runAgentLoop } = await load(pkg, "agent-loop.js");
    for (const at of ["tool", "finish", "turn_end", "steer", "follow", "prepare", "catch-up", "none"]) {
      const controller = new AbortController();
      const { signal } = controller;
      const events = [];
      const step = (name) => {
        assert.equal(signal.aborted, false, `${at}: ${name} after Stop`);
        if (at === name) controller.abort();
      };
      let polls = 0, requests = 0, finishes = 0;
      const messages = await runAgentLoop([user], {
        messages: [], tools: [{
          name: "fixture", label: "fixture", description: "fixture", parameters: { type: "object", properties: {} },
          execute: async () => {
            step("tool");
            return { content: reply.content, details: {}, terminate: at === "follow" };
          },
        }],
      }, {
        model: current, convertToLlm: (messages) => messages,
        finishTurn: ({ toolResults }) => {
          finishes++;
          if (!toolResults.length) return { action: "end" };
          if (at === "finish") controller.abort();
          return { action: "continue" };
        },
        getSteeringMessages: () => { step(["initial", "steer", "catch-up"][polls++]); return []; },
        getFollowUpMessages: () => { step("follow"); return [user]; },
        prepareNextTurn: async () => { step("prepare"); },
      }, (event) => {
        events.push(event);
        if (event.type === "turn_end" && at === event.type) controller.abort();
      }, signal, () => {
        step("request");
        const stream = new AssistantMessageEventStream();
        const message = requests++ === 0 ? {
          ...reply, stopReason: "toolUse", content: [{ type: "toolCall", name: "fixture", id: "a", arguments: {} }],
        } : reply;
        stream.push({ type: "done", reason: message.stopReason, message });
        return stream;
      });
      assert.equal(requests, at === "none" ? 2 : 1, at);
      assert.equal(finishes, requests);
      assert.deepEqual(events.filter(e => e.type === "turn_start").length, requests);
      const results = messages.filter(m => m.role === "toolResult");
      assert.equal(results.length, 1);
      assert.equal(results[0].isError, false);
      assert.deepEqual(results[0].content, reply.content);
      assert.deepEqual(events.find(e => e.type === "turn_end").toolResults, results);
      assert.deepEqual(events.filter(e => e.type === "agent_end"), [{ type: "agent_end", messages }]);
    }
  });
}

function session({ model = candidate, probe = () => reply, runtime = true } = {}) {
  const calls = [];
  const s = Object.create(AgentSession.prototype);
  s._modelRuntime = {
    getModel: (provider, id) => provider === model?.provider && id === model?.id ? model : undefined,
    getAuth: async () => ({ auth: { apiKey: "fixture", headers: { keep: "yes", deleted: null }, baseUrl: "fixture:" } }),
  };
  s.agent = {
    state: { model: current, thinkingLevel: "high", messages: [user] },
    streamFunction: (model, context, options) => {
      calls.push({ model, context, options });
      return { result: async () => context.messages[0].content === "say hi" ? probe(options) : reply };
    },
  };
  if (runtime) markRuntimeStreamFunction(s.agent.streamFunction, s._modelRuntime);
  s.settingsManager = { getRetrySettings: () => undefined };
  return { s, calls };
}

function compact(s, reason, signal) {
  return s._runDefaultCompaction({
    firstKeptEntryId: "kept", messagesToSummarize: [user], isSplitTurn: true, turnPrefixMessages: [user],
    tokensBefore: 10000, settings: { reserveTokens: 10001 },
    fileOps: { read: new Set(), edited: new Set(), written: new Set() },
  }, s.model, "focus", signal, reason);
}

test("one fresh runtime probe per compaction; split summaries use effective budgets and no explicit OAuth key", async () => {
  const { s, calls } = session();
  let authCalls = 0;
  s._modelRuntime.getAuth = () => { authCalls++; };
  for (const reason of ["manual", "threshold", "overflow"]) {
    const result = await compact(s, reason);
    assert.equal(result.usage.totalTokens, 6);
    assert.equal(result.firstKeptEntryId, "kept");
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.options.maxTokens), [512, 8000 + 16384, 5000 + 16384]);
    assert.deepEqual(calls.map(c => c.options.timeoutMs), [15000, 180000, 180000]);
    assert.equal(calls[0].options.maxRetries, 0);
    assert.equal(calls[0].context.messages.length, 1);
    assert.equal(calls[0].context.messages[0].content, "say hi");
    for (const { model, options } of calls) {
      assert.equal(model, candidate);
      assert.equal(options.cacheRetention, "none");
      assert.equal(options.apiKey, undefined);
    }
    assert.equal(s.model, current);
    calls.length = 0;
  }
  assert.equal(authCalls, 0);
});

test("provider/model/path override, resolved endpoint and headers are shared by probe and summary", async (t) => {
  process.env.PI_SUMMARIZATION_FALLBACK_MODEL = "other/team/fast";
  t.after(() => { delete process.env.PI_SUMMARIZATION_FALLBACK_MODEL; });
  const { s, calls } = session({ runtime: false, model: { ...candidate, provider: "other", id: "team/fast", reasoning: false } });
  await compact(s, "manual");
  assert.deepEqual(calls.map(c => c.options.maxTokens), [512, 8000, 5000]);
  for (const { model, options } of calls) {
    assert.equal(model.id, "team/fast");
    assert.equal(model.baseUrl, "fixture:");
    assert.deepEqual(options.headers, { keep: "yes" });
    assert.equal(options.reasoning, undefined);
  }
});

test("missing, same or unauthenticated candidate skips probe; non-clean probes fall back once", async () => {
  for (const config of [{ model: null }, { runtime: false }, { model: current }]) {
    const { s, calls } = session(config);
    s._modelRuntime.getModel = () => config.model === undefined ? candidate : config.model;
    s._modelRuntime.getAuth = async () => ({ auth: {} });
    s._modelRuntime.isUsingOAuth = () => false;
    assert.equal((await s._getSummarizationRequestAuth(current)).model, current);
    assert.equal(calls.length, 0);
  }
  for (const probe of [() => ({ stopReason: "length" }), () => ({ ...reply, errorMessage: "bad" }), () => { throw Error("bad"); }]) {
    const { s, calls } = session({ probe });
    await compact(s, "manual");
    assert.deepEqual(calls.map(c => c.model), [candidate, current, current]);
  }
});

test("probe deadline falls back even if ignored; caller cancellation never starts a summary", async (t) => {
  for (const stop of [false, true]) {
    const caller = new AbortController();
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const { s, calls } = session({ probe: () => {
      (stop ? caller : deadline).abort();
      return new Promise(() => {});
    } });
    const pending = compact(s, "threshold", caller.signal);
    if (stop) await assert.rejects(pending, { name: "AbortError" });
    else await pending;
    assert.equal(timeout.mock.calls[0].arguments[0], 15000);
    timeout.mock.restore();
    assert.deepEqual(calls.map(c => c.model), stop ? [candidate] : [candidate, current, current]);
    assert.equal(calls[0].options.signal.aborted, true);
  }
});

test("virtual route is resolved once; same physical model and bug reports skip probe", async () => {
  const { s, calls } = session();
  let routes = 0;
  s._modelRuntime.resolveModel = async () => { routes++; return { model: candidate, thinkingLevel: "low" }; };
  const request = await s._getSummarizationRequestAuth({ ...current, api: "pi-virtual" });
  assert.equal(request.thinkingLevel, "low");
  assert.equal(routes, 1);
  assert.equal((await s._getSummarizationRequestAuth(current, undefined, false)).model, current);
  assert.equal(calls.length, 0);
});

function summarize(model, level, stream, retry, reserve = 16384) {
  return generateSummaryWithUsage([user], model, reserve, undefined, undefined, undefined, undefined, undefined,
    level, stream, undefined, retry, undefined, "route");
}

test("history budget adds Pi thinking allowance, honors model cap and preserves upstream routing", async () => {
  for (const [level, extra] of [[undefined, 0], ["off", 0], ["minimal", 1024], ["low", 2048], ["medium", 8192], ["high", 16384], ["xhigh", 16384], ["max", 16384]]) {
    for (const maxTokens of [16000, 65536]) {
      await summarize({ ...current, maxTokens }, level, (_model, _context, options) => {
        assert.equal(options.maxTokens, Math.min(maxTokens, 13107 + extra));
        assert.equal(options.sessionId, "route");
        return { result: async () => reply };
      });
    }
  }
});

test("only the existing internal retry ceiling: no increases, no policy mutation, no provider override", async () => {
  for (const [enabled, maxRetries, attempts] of [[true, 100, 3], [true, 1, 2], [false, 100, 1]]) {
    const retry = Object.freeze({ enabled, maxRetries, baseDelayMs: 1, maxAgentDelayMs: 1 });
    let count = 0;
    const streamFn = (_model, _context, options) => {
      count++;
      assert.equal(options.maxRetries, undefined);
      return { result: async () => ({ ...reply, stopReason: "error", errorMessage: "503 service unavailable" }) };
    };
    await assert.rejects(summarize(current, "high", streamFn, retry), /Summarization failed/);
    assert.equal(count, attempts);
    count = 0;
    const result = await generateBranchSummary([{ type: "message", id: "one", message: user }], { model: current, streamFn, retry });
    assert.match(result.error, /503/);
    assert.equal(count, attempts);
  }
});

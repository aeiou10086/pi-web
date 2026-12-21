import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices, createAgentSessionServices, createEventBus, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createJiti } from "jiti";
import { createWebNotifier } from "../integrations/pi-mac-notify/web/notify.js";

const jiti = createJiti(import.meta.url);
const { bindTaskCompletion } = await jiti.import("./task-completion.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createSubagentController, hasUnsettledSubagentRun } = await jiti.import("./subagent-runtime.ts");
const { createSubagentExtension, SUBAGENT_NOTIFICATION_PREFIX } = await jiti.import("./subagent-extension.ts");
const answer = (text) => fauxAssistantMessage([fauxText(text)]);
const callTool = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(check) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for fixture phase");
    await tick();
  }
}

// Pause a real SDK model call until the test releases it, including on assertion failure.
function gatedReply(t, text) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  return {
    entered: entered.promise,
    release: release.resolve,
    async respond() {
      entered.resolve();
      await release.promise;
      return answer(text);
    },
  };
}

const textOf = (message) => typeof message.content === "string"
  ? message.content
  : message.content.map((block) => block.text ?? "").join("");
/** A subagent report as the model sees it: pi replays the custom message as a user turn. */
const isReport = (message) => message.role === "user" && textOf(message).startsWith(SUBAGENT_NOTIFICATION_PREFIX);
const isChildRequest = (context) => context.messages.some((message) => message.role === "user" && textOf(message).includes("Return a report."));
const reportEntries = (session) => session.sessionManager.getEntries()
  .filter((entry) => entry.type === "custom_message" && entry.customType === "pi-web:subagent-notification");

/**
 * A main session (real AgentSession behind pi-web's wrapper) that loads the subagent tools and a
 * `hold` tool that runs until the test releases it, plus a controller whose children are real
 * sessions on the same faux provider.
 */
async function familyFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-family-completion-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const sessions = new Map();
  t.after(async () => {
    for (const wrapper of sessions.values()) {
      wrapper.destroy();
    }
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, "agents"));
  await writeFile(join(dir, "agents", "fixture.md"), [
    "---", "description: Synthetic notification fixture.", "tools: read",
    "load_skills: false", "load_extensions: false", "mcp: off", "codemode: off", "---", "Report the result.",
  ].join("\n"));
  const faux = fauxProvider({ models: [{ id: "family-fixture" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  let controller;
  const runtime = new Proxy({}, { get: (_target, name) => (...args) => controller.extensionRuntime[name](...args) });
  const hold = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  t.after(() => hold.release.resolve());
  const holdTool = (pi) => {
    pi.registerTool({
      name: "hold",
      label: "hold",
      description: "Run until the test releases it.",
      parameters: Type.Object({}),
      async execute() {
        hold.entered.resolve();
        await hold.release.promise;
        return { content: [{ type: "text", text: "held" }], details: undefined };
      },
    });
  };
  const eventBus = createEventBus();
  const taskCompletion = bindTaskCompletion(eventBus);
  const idleEvents = [];
  eventBus.on("pi-web/v1/task-idle", (event) => idleEvents.push(event));
  const captured = [];
  const macNotify = (pi) => {
    createWebNotifier(pi, {
      role: "staging",
      send: async ({ title }) => { captured.push(title); return "submitted"; },
    });
  };
  const services = await createAgentSessionServices({
    cwd: dir, agentDir: dir, modelRuntime, settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      eventBus,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createSubagentExtension(runtime, () => []), holdTool, macNotify],
    },
  });
  const { session: parent } = await createAgentSessionFromServices({
    services, sessionManager: SessionManager.create(dir, join(dir, "sessions")), model: faux.getModel("family-fixture"),
  });
  const pushed = [];
  const root = new AgentSessionWrapper(parent, {
    taskCompletion,
    onAgentRunComplete: (id) => pushed.push(id),
  });
  sessions.set(parent.sessionId, root);
  root.start();
  root.beginExtensionBinding();
  await root.waitUntilReady();
  const ends = [];
  const queued = [];
  root.onEvent((event) => {
    if (event.type === "agent_settled" || event.type === "prompt_done") ends.push(event);
    if (event.type === "queue_update") queued.push(...event.steering, ...event.followUp);
  });
  controller = createSubagentController({
    getSession: (id) => sessions.get(id),
    registerSession: (inner) => {
      const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
      sessions.set(inner.sessionId, wrapper);
      wrapper.start();
      return wrapper;
    },
    resolveSessionPath: async (id) => sessions.get(id)?.sessionFile ?? null,
    reopenSession: async () => { throw new Error("Fixture should keep its sessions alive"); },
    invalidateSessionList() {},
    isBuiltInSubagentsEnabled: () => true,
  });
  /** A background child the way the `Agent` tool starts one, its report sent to the parent. */
  const startChild = async () => {
    const execution = await controller.extensionRuntime.start({
      parentContext: { sessionManager: parent.sessionManager }, parentToolCallId: "fixture-call",
      profile: "fixture", task: "Return a report.", description: "Background fixture", runInBackground: true,
    });
    const notification = execution.completion.then((run) => controller.extensionRuntime.notifyParent(run));
    return { execution, notification };
  };
  return { faux, parent, root, ends, pushed, captured, idleEvents, queued, hold, startChild };
}

for (const finalName of ["YUE-SWARM", "", undefined]) {
  test(`real SDK: task idle carries the final session title (${finalName === undefined ? "unnamed" : finalName || "cleared"})`, { timeout: 20_000 }, async (t) => {
    const { faux, parent, root, captured, idleEvents } = await familyFixture(t);
    const reply = gatedReply(t, "Finished.");
    faux.setResponses([reply.respond]);
    if (finalName !== undefined) parent.setSessionName("Old name");
    await root.send({ type: "prompt", message: "Complete the fixture." });
    await reply.entered;
    if (finalName !== undefined) parent.setSessionName(finalName);
    reply.release();
    await until(() => captured.length === 1);
    const displayTitle = finalName || "Complete the fixture.";
    assert.deepEqual(idleEvents, [{ sessionId: root.sessionId, sessionName: finalName || undefined, displayTitle }]);
    assert.equal(Object.hasOwn(idleEvents[0], "sessionName"), true);
    assert.equal(Object.hasOwn(idleEvents[0], "displayTitle"), true);
    assert.deepEqual(captured, [`Pi Web · ${displayTitle}`]);
  });
}

test("real SDK: a main session announces its task once, after the run its last subagent report starts (#1434)", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, pushed, captured, startChild } = await familyFixture(t);
  const firstReply = gatedReply(t, "Background task dispatched.");
  const childReply = gatedReply(t, "Child report.");
  const finalReply = gatedReply(t, "Final synthesis.");
  faux.setResponses([firstReply.respond, childReply.respond, finalReply.respond]);
  await root.send({ type: "prompt", message: "Delegate a task, then synthesize its report." });
  await firstReply.entered;
  const { notification } = await startChild();
  await childReply.entered;
  firstReply.release();
  await until(() => ends.some((event) => event.type === "prompt_done"));
  assert.equal(root.isRunning(), false);
  assert.equal(hasUnsettledSubagentRun(root.sessionId), true);
  assert.deepEqual(pushed, [], "the main session is idle, but its child is still running");
  assert.deepEqual(captured, [], "no Mac notification at the parent's first settlement");
  // The page reads the same from the run's end: no chime, no notification.
  assert.deepEqual(ends.map((event) => [event.type, event.subagentsActive]), [
    ["agent_settled", true],
    ["prompt_done", true],
  ]);

  ends.length = 0;
  childReply.release();
  await finalReply.entered;
  assert.equal(root.isRunning(), true);
  // The report's turn has started: from here the parent's run stands for it.
  assert.equal(hasUnsettledSubagentRun(root.sessionId), false);
  assert.deepEqual(pushed, [], "the child's report alone is not completion");
  assert.deepEqual(captured, [], "no Mac notification while the parent synthesizes the report");
  parent.setSessionName("Parent synthesis");
  finalReply.release();
  await notification;
  assert.equal(root.isRunning(), false);
  assert.equal(parent.getLastAssistantText(), "Final synthesis.");
  assert.deepEqual(pushed, [root.sessionId]);
  assert.deepEqual(captured, ["Pi Web · Parent synthesis"]);
  assert.deepEqual(ends, [{ type: "agent_settled", aborted: false }]);
});

test("real SDK: separate child reports trigger just one Mac notification after the last synthesis", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, captured, idleEvents, startChild } = await familyFixture(t);
  const dispatch = gatedReply(t, "Both tasks dispatched.");
  const first = gatedReply(t, "First report.");
  const second = gatedReply(t, "Second report.");
  faux.setResponses([
    dispatch.respond, first.respond, second.respond, answer("One report in."), answer("Both reports in."),
  ]);
  await root.send({ type: "prompt", message: "Combine two reports." });
  await dispatch.entered;
  const childA = await startChild();
  await first.entered;
  const childB = await startChild();
  await second.entered;
  dispatch.release();
  await until(() => ends.some((event) => event.type === "prompt_done"));
  assert.deepEqual(captured, []);

  first.release();
  await childA.notification;
  assert.equal(reportEntries(parent).length, 1);
  assert.equal(parent.getLastAssistantText(), "One report in.");
  assert.equal(hasUnsettledSubagentRun(root.sessionId), true);
  assert.deepEqual(captured, [], "the second child is still running");

  second.release();
  await childB.notification;
  assert.equal(reportEntries(parent).length, 2);
  assert.equal(parent.getLastAssistantText(), "Both reports in.");
  assert.deepEqual(idleEvents, [{ sessionId: root.sessionId, sessionName: undefined, displayTitle: "Combine two reports." }]);
  assert.deepEqual(captured, ["Pi Web · Combine two reports."]);
});

test("real SDK: a late child report wakes the stopped parent without a Mac notification", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, captured, hold, startChild } = await familyFixture(t);
  const child = gatedReply(t, "Late report.");
  faux.setResponses([callTool("hold", {}), child.respond, answer("Read the late report.")]);
  await root.send({ type: "prompt", message: "Work while the child runs." });
  await hold.entered.promise;
  const { notification } = await startChild();
  await child.entered;
  const signal = parent.agent.signal;
  const stopping = root.send({ type: "abort" });
  await until(() => signal.aborted);
  hold.release.resolve();
  await stopping;
  await until(() => ends.some((event) => event.type === "prompt_done" && event.aborted));
  assert.deepEqual(captured, []);

  child.release();
  await notification;
  assert.equal(reportEntries(parent).length, 1);
  assert.equal(parent.getLastAssistantText(), "Read the late report.");
  assert.deepEqual(ends.at(-1), { type: "agent_settled", aborted: false });
  assert.deepEqual(captured, [], "the report's successful run cannot revive the stopped task");
});

for (const scenario of ["stop while idle", "child error"]) {
  test(`real SDK: no Mac notification after ${scenario} despite a final parent reply`, { timeout: 20_000 }, async (t) => {
    const { faux, root, parent, ends, captured, startChild } = await familyFixture(t);
    const dispatch = gatedReply(t, "Working.");
    const child = gatedReply(t, "Report.");
    faux.setResponses([dispatch.respond, async () => {
      const result = await child.respond();
      return scenario === "child error" ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "fixture error" }) : result;
    }, answer("Summary.")]);
    await root.send({ type: "prompt", message: "Work on the task." });
    await dispatch.entered;
    const { notification } = await startChild();
    await child.entered;
    dispatch.release();
    await until(() => ends.some((event) => event.type === "prompt_done"));
    assert.equal(root.isRunning(), false);
    assert.deepEqual(captured, []);
    if (scenario === "stop while idle") await root.send({ type: "abort" });
    child.release();
    await notification;
    assert.equal(parent.getLastAssistantText(), "Summary.");
    assert.equal(reportEntries(parent).length, 1);
    assert.deepEqual(captured, []);
  });
}

/** Let a pending notification reach the parent wrapper and subscribe to its run. */
async function settle() {
  for (let i = 0; i < 20; i += 1) await tick();
}

test("real SDK: a report that arrives during a tool call reaches the parent's next model call in the same run (#1727)", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, pushed, captured, queued, hold, startChild } = await familyFixture(t);
  const parentRequests = [];
  faux.setResponses(Array.from({ length: 6 }, () => (context) => {
    if (isChildRequest(context)) return answer("Child report.");
    parentRequests.push(context);
    return parentRequests.length === 1 ? callTool("hold", {}) : answer("Synthesis with the report.");
  }));
  await root.send({ type: "prompt", message: "Work on something while a subagent runs." });
  await hold.entered.promise;
  const { execution, notification } = await startChild();
  await execution.completion;
  await settle();
  assert.equal(root.isRunning(), true, "the child finished while the parent's tool still runs");
  assert.deepEqual(captured, []);

  hold.release.resolve();
  await notification;
  await until(() => !root.isRunning());

  assert.equal(parentRequests.length, 2, "one run: no turn of its own for the report");
  const roles = parentRequests[1].messages.slice(-2).map((message) => (isReport(message) ? "report" : message.role));
  assert.deepEqual(roles, ["toolResult", "report"], "the request after the tool batch carries the report");
  assert.equal(reportEntries(parent).length, 1);
  assert.equal(parent.getLastAssistantText(), "Synthesis with the report.");
  assert.deepEqual(queued, [], "a queued report is no composer row");
  assert.deepEqual(ends.map((event) => event.type), ["agent_settled", "prompt_done"]);
  assert.deepEqual(pushed, [root.sessionId], "the run that took the report announces the task once");
  assert.deepEqual(captured, ["Pi Web · Work on something while a subagent runs."]);
});

test("real SDK: a report the parent is collecting with get_subagent_result is not steered in as well (#1727)", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, startChild } = await familyFixture(t);
  const childGate = Promise.withResolvers();
  t.after(() => childGate.resolve());
  let childId;
  const parentRequests = [];
  faux.setResponses(Array.from({ length: 6 }, () => async (context) => {
    if (isChildRequest(context)) {
      await childGate.promise;
      return answer("Child report.");
    }
    parentRequests.push(context);
    return parentRequests.length === 1
      ? callTool("get_subagent_result", { agent_id: childId, wait: true })
      : answer("Collected.");
  }));
  const { execution, notification } = await startChild();
  childId = execution.run.sessionId;
  let waiting = false;
  const unsubscribe = parent.subscribe((event) => {
    if (event.type === "tool_execution_start" && event.toolName === "get_subagent_result") waiting = true;
  });
  t.after(unsubscribe);
  await root.send({ type: "prompt", message: "Wait for the subagent's report." });
  await until(() => waiting);

  // The child finishes while the parent polls for it.
  childGate.resolve();
  await notification;
  await until(() => !root.isRunning());

  assert.equal(parentRequests.length, 2);
  const last = parentRequests[1].messages.at(-1);
  assert.equal(last.role, "toolResult");
  assert.match(textOf(last), /Child report\./);
  assert.equal(parentRequests[1].messages.filter(isReport).length, 0, "the tool result is the report");
  assert.equal(reportEntries(parent).length, 0);
  assert.deepEqual(ends.map((event) => event.type), ["agent_settled", "prompt_done"]);
});

test("real SDK: a report Stop clears from pi's steering queue still reaches the parent, in a run of its own (#1727)", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, queued, hold, startChild } = await familyFixture(t);
  const parentRequests = [];
  faux.setResponses(Array.from({ length: 6 }, () => (context) => {
    if (isChildRequest(context)) return answer("Child report.");
    parentRequests.push(context);
    if (parentRequests.length === 1) return callTool("hold", {});
    return answer(context.messages.some(isReport) ? "Read the report after Stop." : "Stopped.");
  }));
  await root.send({ type: "prompt", message: "Work on something while a subagent runs." });
  await hold.entered.promise;
  const { execution, notification } = await startChild();
  await execution.completion;
  await settle();

  // Stop right after the report was queued at the turn boundary, before pi took it: the
  // wrapper's Stop clears pi's queues, then aborts.
  let stop;
  const unsubscribe = parent.subscribe((event) => {
    if (event.type !== "turn_end" || stop) return;
    stop = { reportQueued: parent.agent.hasQueuedMessages(), cleared: parent.clearQueue(), aborted: parent.abort() };
  });
  t.after(unsubscribe);
  hold.release.resolve();
  await notification;
  await stop.aborted;
  await until(() => !root.isRunning());

  assert.equal(stop.reportQueued, true, "Stop came with the report queued as a steer");
  assert.deepEqual(stop.cleared, { steering: [], followUp: [] }, "nothing for the composer to recall");
  assert.deepEqual(queued, []);
  const reportRequests = parentRequests.filter((context) => context.messages.some(isReport));
  assert.equal(reportRequests.length, 1, "delivered once, after Stop");
  assert.equal(reportEntries(parent).length, 1);
  assert.equal(parent.getLastAssistantText(), "Read the report after Stop.");
});

test("real SDK: stop_subagent ends a running background child, and its report is not sent in as well (#2029)", { timeout: 20_000 }, async (t) => {
  const { faux, parent, root, ends, startChild } = await familyFixture(t);
  const childStarted = Promise.withResolvers();
  const never = Promise.withResolvers();
  t.after(() => never.resolve());
  let childId;
  const parentRequests = [];
  faux.setResponses(Array.from({ length: 6 }, () => async (context, options) => {
    if (isChildRequest(context)) {
      childStarted.resolve();
      // A model call in flight: only the child's abort ends it.
      await new Promise((resolve) => {
        if (options?.signal?.aborted) resolve();
        options?.signal?.addEventListener("abort", resolve, { once: true });
        never.promise.then(resolve);
      });
      return answer("Child report.");
    }
    parentRequests.push(context);
    return parentRequests.length === 1
      ? callTool("stop_subagent", { agent_id: childId })
      : answer("Stopped it.");
  }));
  const { execution, notification } = await startChild();
  childId = execution.run.sessionId;
  await childStarted.promise;

  await root.send({ type: "prompt", message: "The subagent's work is no longer needed." });
  await notification;
  await until(() => !root.isRunning());

  assert.equal((await execution.completion).status, "aborted");
  assert.equal(parentRequests.length, 2, "one run: the stop needs no turn of its own");
  const last = parentRequests[1].messages.at(-1);
  assert.equal(last.role, "toolResult");
  assert.equal(textOf(last), `Subagent ${childId} was stopped.`);
  assert.equal(parentRequests[1].messages.filter(isReport).length, 0, "the tool result is the report");
  assert.equal(reportEntries(parent).length, 0);
  assert.deepEqual(ends.map((event) => event.type), ["agent_settled", "prompt_done"]);
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, wrapRegisteredTool } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { remoteToolOptions } = await jiti.import("./remote-agent-tools.ts");
const { createRemoteBashOperations, REMOTE_SESSION_STATE_ENTRY_TYPE } = await jiti.import("./remote-workspace.ts");

// Use the SDK's actual argument preparation, validation and dispatch order.
test("SSH edit normalizes legacy and encoded edits before validation without bypassing the live route", async () => {
  const command = "ssh dev@fixture.invalid";
  const data = { command, cwd: "/work", connected: true, routeRemoteTools: true };
  const manager = {
    getCwd: () => "/not-a-local-workspace",
    getEntries: () => [{ type: "custom", customType: REMOTE_SESSION_STATE_ENTRY_TYPE, data }],
  };
  const calls = [];
  const text = (text) => ({ content: [{ type: "text", text }], details: {} });
  const tools = new Map([
    ["remote", { definition: { execute: async () => text("Connected: fixture; tool routing: remote") } }],
    ["edit", { definition: { execute: async (_, args) => { calls.push(args); return text("edited"); } } }],
  ]);
  const extensions = () => ({ extensions: [{ path: "/mock/pi-ssh-remote.ts", tools }] });
  const { customTools: [definition] } = remoteToolOptions({ command }, manager, extensions, ["edit"]);
  const edit = wrapRegisteredTool({ definition }, { createToolContext: () => ({}) });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  const agent = new Agent({ streamFn: runtime.streamSimple.bind(runtime), initialState: { model: faux.getModel(), tools: [edit] } });
  const change = { oldText: "before", newText: "after" };
  const variants = [change, { edits: JSON.stringify([change]) }, { edits: change }, { edits: [change] }, { edits: "not JSON" }];
  faux.setResponses([
    fauxAssistantMessage(variants.map((args, i) => fauxToolCall("edit", { path: `file-${i}`, ...args }, { id: `edit-${i}` })), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await agent.prompt("try edits");
  assert.deepEqual(calls.sort((a, b) => a.path.localeCompare(b.path)), [0, 1, 2, 3].map((i) => ({ path: `file-${i}`, edits: [change] })));
  assert.equal(agent.state.messages.find((m) => m.toolCallId === "edit-4").isError, true);
  data.connected = false;
  await assert.rejects(edit.execute("blocked", { path: "file", edits: [change] }), /disconnected/);
  assert.equal(calls.length, 4);
});

test("SSH ! streams interleaved output intact, ignores only login noise, and fails closed on cd or cancellation", {
  skip: process.platform === "win32",
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-ssh 'fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // No real ssh in this child process's PATH. Run only the final command on a local fixture.
  await writeFile(join(dir, "ssh"), `#!/bin/sh
for arg do :; done
printf 'bash: warning: setlocale: LC_ALL: cannot change locale\\n' >&2
exec /bin/sh -c "$arg"
`, { mode: 0o700 });
  const previous = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => { process.env.PATH = previous; });
  const target = { host: "fixture.invalid", username: "dev", port: 22 };
  const run = (cwd, command, signal) => {
    const chunks = [];
    return createRemoteBashOperations(target, cwd).exec(command, "", { onData: (chunk) => chunks.push(chunk), signal })
      .then(({ exitCode }) => ({ exitCode, output: Buffer.concat(chunks).toString() }));
  };
  const result = await run(dir, "printf ' a'; printf '错' >&2; printf ' LC_ALL\\n'; printf 'last ' >&2; exit 7");
  assert.deepEqual(result, { exitCode: 7, output: " a错 LC_ALL\nlast " });
  const failed = await run(join(dir, "absent"), "true; printf WRONG");
  assert.notEqual(failed.exitCode, 0);
  assert.doesNotMatch(failed.output, /WRONG/);
  assert.deepEqual(await run(dir, "printf WRONG", AbortSignal.abort()), { exitCode: null, output: "" });
});

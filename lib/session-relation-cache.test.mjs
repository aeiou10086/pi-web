import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as timers from "node:timers/promises";
import test from "node:test";
import ts from "typescript";

// Load only the reader and real relation parser. No SDK, project discovery,
// agent directory, persistent scanner index or live configuration.
function load(name, imports = {}) {
  const source = readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (id) => imports[id] ?? {});
  return exports;
}

const subagents = load("subagents", { "./tool-presets": { PRESET_READ_ONLY: [] } });
const sessionPath = load("session-path", { "node:path": path });
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-relation-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    delete globalThis.__piSessionListCache;
    delete globalThis.__piSessionListGeneration;
    delete globalThis.__piSessionPathCache;
    delete globalThis.__piPathToSessionIdCache;
  });
  const rows = [];
  const probes = { opens: 0, parses: 0, failNext: false };
  const reader = load("session-reader", {
    path,
    "node:timers/promises": timers,
    "fs/promises": {
      ...fs,
      open(...args) {
        probes.opens++;
        if (probes.failNext) {
          probes.failNext = false;
          throw new Error("temporary open failure");
        }
        return fs.open(...args);
      },
    },
    "./session-path": sessionPath,
    "./session-list-scanner": { listSessionsIncremental: async () => rows },
    "./project-identity": { projectIdentityKey: () => "synthetic" },
    "./subagents": {
      ...subagents,
      readSubagentRun(...args) {
        probes.parses++;
        probes.onParse?.();
        return subagents.readSubagentRun(...args);
      },
    },
  });
  function add(id, parentSessionPath) {
    const row = { id, path: path.join(dir, `${id}.jsonl`), parentSessionPath, cwd: "",
      created: new Date(0), modified: new Date(0), messageCount: 0, firstMessage: "" };
    rows.push(row);
    return row;
  }
  const parent = add("parent");
  return { rows, parent, probes, child: (id) => add(id, parent.path),
    list: () => reader.listAllSessions({ force: true }), summaries: reader.listSessionSummaries };
}

function result(status) {
  return JSON.stringify({ type: "custom", customType: "pi-web:subagent-result", data: { status, result: "private" } });
}

function transcript(row, profile, bytes = 0) {
  return [
    JSON.stringify({ type: "session", id: row.id, parentSession: row.parentSessionPath }),
    JSON.stringify({ type: "custom", customType: "pi-web:subagent", data: {
      version: 1, parentSessionId: "parent", parentSessionPath: row.parentSessionPath,
      profile, description: "demo", task: "private",
    } }),
    JSON.stringify({ type: "message", message: { content: "x".repeat(bytes) } }),
    result("completed"),
  ].join("\n");
}

test("summaries and forced lists reuse positive and negative probes, not the parent map", async (t) => {
  const { rows, parent, child, probes, list, summaries } = fixture(t);
  const fork = child("fork");
  const agent = child("agent");
  writeFileSync(fork.path, '{}\n{"type":"message"}\n');
  writeFileSync(agent.path, transcript(agent, "Explore", 512 * 1024));
  const first = await summaries();
  assert.deepEqual(first[1].relation, { kind: "fork", originSessionId: "parent" });
  assert.deepEqual(first[2].relation, { kind: "subagent", parentSessionId: "parent", profile: "Explore", description: "demo", status: "completed" });
  first[2].relation.profile = "mutated";
  parent.id = "remapped";
  const second = await list();
  assert.equal(second[1].relation.originSessionId, "remapped");
  assert.equal(second[2].parentSessionId, "remapped");
  assert.equal(second[2].relation.profile, "Explore");
  rows.shift();
  assert.deepEqual((await summaries())[0].relation, { kind: "fork" });
  assert.equal(probes.opens, 2);
  assert.equal(probes.parses, 2);
  appendFileSync(agent.path, `\n${result("failed")}\n`);
  assert.equal((await list())[1].relation.status, "failed");
  assert.equal(probes.parses, 3);
  writeFileSync(fork.path, transcript(fork, "new"));
  assert.equal((await list())[0].relation.profile, "new");
  assert.equal(probes.parses, 4);
});

test("restored mtime, in-place rewrite, atomic replacement, missing file and I/O retry", async (t) => {
  const { child, probes, list } = fixture(t);
  const row = child("agent");
  const write = (file, profile) => {
    writeFileSync(file, transcript(row, profile));
    utimesSync(file, 1700000000, 1700000000);
  };
  write(row.path, "one");
  assert.equal((await list())[1].relation.profile, "one");
  await new Promise((resolve) => setTimeout(resolve, 20));
  write(row.path, "two");
  assert.equal((await list())[1].relation.profile, "two");
  write(`${row.path}.tmp`, "six");
  renameSync(`${row.path}.tmp`, row.path);
  assert.equal((await list())[1].relation.profile, "six");
  rmSync(row.path);
  assert.equal((await list())[1].relation.kind, "fork");
  write(row.path, "ten");
  probes.failNext = true;
  assert.equal((await list())[1].relation.kind, "fork");
  assert.equal((await list())[1].relation.profile, "ten");
});

test("replacement during a probe is rechecked before caching", async (t) => {
  const { child, probes, list } = fixture(t);
  const row = child("agent");
  writeFileSync(row.path, transcript(row, "old"));
  writeFileSync(`${row.path}.tmp`, transcript(row, "new") + "\n{}".repeat(300) + "\n{torn");
  probes.onParse = () => {
    probes.onParse = undefined;
    renameSync(`${row.path}.tmp`, row.path);
  };
  assert.equal((await list())[1].relation.profile, "new");
  assert.equal((await list())[1].relation.status, "completed");
  assert.equal(probes.parses, 2);
});

test("large display fields evict older projections under the text budget", async (t) => {
  const { rows, child, probes, list } = fixture(t);
  const first = child("first");
  writeFileSync(first.path, transcript(first, "first"));
  await list();
  rows.pop();
  for (let i = 0; i < 20; i++) {
    const row = child(`large-${i}`);
    writeFileSync(row.path, transcript(row, "p".repeat(220 * 1024)));
  }
  await list();
  assert.equal(probes.parses, 21);
  rows.splice(1, 20, first);
  assert.equal((await list())[1].relation.profile, "first");
  assert.equal(probes.parses, 22);
});

test("synthetic cold list yields during probes; warm list opens no transcripts", async (t) => {
  const { child, probes, list } = fixture(t);
  const count = 400;
  for (let i = 0; i < count; i++) {
    const row = child(`child-${i}`);
    writeFileSync(row.path, transcript(row, "Explore", 96 * 1024));
  }
  let yielded = false;
  const timer = setInterval(() => { if (probes.parses > 0 && probes.parses < count) yielded = true; }, 1);
  t.after(() => clearInterval(timer));
  const start = performance.now();
  const cold = await list();
  const middle = performance.now();
  clearInterval(timer);
  assert.ok(yielded);
  assert.equal(probes.parses, count);
  const warm = await list();
  const end = performance.now();
  assert.deepEqual(warm, cold);
  assert.equal(probes.opens, count);
  assert.equal(probes.parses, count);
  t.diagnostic(`${count} children: cold ${(middle - start).toFixed(1)} ms, warm ${(end - middle).toFixed(1)} ms`);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { attachSessionProjectInfo } = await jiti.import("./session-reader.ts");

const remote = {
  workspaceKey: "remote:ssh:10.0.0.5:22:root:/srv/job",
  label: "root@10.0.0.5:/srv/job",
  command: "ssh root@10.0.0.5",
  cwd: "/srv/job",
  host: "10.0.0.5",
  port: 22,
  username: "root",
};

function session(id, cwd, extra = {}) {
  return {
    id,
    path: `${id}.jsonl`,
    cwd,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    messageCount: 1,
    firstMessage: id,
    ...extra,
  };
}

function fixture(t, { sidecar = true } = {}) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const agentDir = fs.mkdtempSync(join(tmpdir(), "pi-web-remote-project-"));
  const anchor = join(agentDir, "remote-workspaces", "abc123");
  fs.mkdirSync(anchor, { recursive: true });
  if (sidecar) {
    fs.writeFileSync(
      join(anchor, "remote-workspace.json"),
      JSON.stringify({ ...remote, anchorDir: anchor }),
    );
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });
  return { anchor };
}

test("remote sub-agent sessions inherit the parent's remote project identity", async (t) => {
  const { anchor } = fixture(t);
  const parent = session("parent", anchor, { remoteWorkspace: remote });
  const child = session("child", anchor);

  const [parentInfo, childInfo] = await attachSessionProjectInfo([parent, child]);

  assert.equal(parentInfo.projectRoot, remote.label);
  assert.equal(parentInfo.projectKey, remote.workspaceKey);
  assert.equal(childInfo.projectRoot, remote.label);
  assert.equal(childInfo.projectKey, remote.workspaceKey);
  assert.deepEqual(childInfo.remoteWorkspace, remote);
  // The anchor path must never surface as a project identity.
  assert.notEqual(childInfo.projectKey, anchor);
});

test("anchor dirs resolve from the sidecar when no sibling remote session is listed", async (t) => {
  const { anchor } = fixture(t);
  const [info] = await attachSessionProjectInfo([session("child", anchor)]);

  assert.equal(info.projectRoot, remote.label);
  assert.equal(info.projectKey, remote.workspaceKey);
});

test("anchor dirs keep the cwd when the sidecar is missing", async (t) => {
  const { anchor } = fixture(t, { sidecar: false });
  const [info] = await attachSessionProjectInfo([session("child", anchor)]);

  assert.equal(info.projectRoot, anchor);
  assert.equal(info.projectKey, anchor);
  assert.equal(info.remoteWorkspace, undefined);
});

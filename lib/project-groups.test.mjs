import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { projectIdentityKey } = await jiti.import("./project-identity.ts");
const {
  getProjectActivity,
  getRecentProjects,
  sessionsForProject,
} = await jiti.import("./project-groups.ts");

function session(id, projectRoot, modified) {
  return {
    id,
    path: `${id}.jsonl`,
    cwd: projectRoot,
    projectRoot,
    projectKey: projectIdentityKey(projectRoot, "win32"),
    created: modified,
    modified,
    messageCount: 1,
    firstMessage: id,
  };
}

test("Windows path variants form one recent project using the newest display path", () => {
  const older = session("older", "C:\\Users\\Alex\\Project\\Study\\ELM", "2026-08-12T00:00:00.000Z");
  const newer = session("newer", "c:/users/ALEX/project/study/elm", "2026-08-13T00:00:00.000Z");

  assert.deepEqual(getRecentProjects([older, newer]), [{
    key: older.projectKey,
    root: newer.projectRoot,
  }]);
});

test("project filtering includes every session with the stable identity", () => {
  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");
  const other = session("other", "D:\\Elsewhere", "2026-08-13T01:00:00.000Z");

  assert.deepEqual(
    sessionsForProject([first, second, other], first.projectKey).map((item) => item.id),
    ["first", "second"],
  );
});

test("running and unread counts aggregate under the stable project identity", () => {  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");

  const activity = getProjectActivity(
    [first, second],
    new Set(["first", "second"]),
    new Set(["second"]),
  );

  assert.deepEqual(activity.get(first.projectKey), { running: 2, unread: 1 });
  assert.equal(activity.size, 1);
});

const remoteWorkspace = {
  workspaceKey: "remote:ssh:10.0.0.5:22:root:/srv/job",
  label: "root@10.0.0.5:/srv/job",
  command: "ssh root@10.0.0.5",
  cwd: "/srv/job",
  host: "10.0.0.5",
  port: 22,
  username: "root",
};
const anchorDir = "/home/alex/.pi/agent/remote-workspaces/fddd0d63bd712029";

/** The shape attachSessionProjectInfo() returns for a remote session. */
function attachedRemoteSession(id, modified) {
  return {
    ...session(id, anchorDir, modified),
    projectRoot: remoteWorkspace.label,
    projectKey: remoteWorkspace.workspaceKey,
    remoteWorkspace,
  };
}

test("a remote project is listed by its SSH target, never by its anchor dir", () => {
  const remote = attachedRemoteSession("remote", "2026-08-12T00:00:00.000Z");

  assert.deepEqual(getRecentProjects([remote]), [{
    key: remoteWorkspace.workspaceKey,
    root: remoteWorkspace.label,
  }]);
});

test("anchor-cwd rows without a remote descriptor join the remote project", () => {
  const parent = attachedRemoteSession("parent", "2026-08-12T00:00:00.000Z");
  // Sub-agent / transient rows: anchor cwd, no project identity of their own.
  const child = {
    ...session("child", anchorDir, "2026-08-13T00:00:00.000Z"),
    projectRoot: undefined,
    projectKey: undefined,
  };

  assert.deepEqual(getRecentProjects([parent, child]), [{
    key: remoteWorkspace.workspaceKey,
    root: remoteWorkspace.label,
  }]);
  assert.deepEqual(
    sessionsForProject([parent, child], remoteWorkspace.workspaceKey).map((item) => item.id),
    ["parent", "child"],
  );
  assert.deepEqual(
    [...getProjectActivity([parent, child], new Set(["child"]), new Set()).entries()],
    [[remoteWorkspace.workspaceKey, { running: 1, unread: 0 }]],
  );
});

test("a promoted remote session is keyed by the remote identity, not the anchor dir", () => {
  const transient = {
    ...session("transient", anchorDir, "2026-08-13T00:00:00.000Z"),
    projectRoot: undefined,
    projectKey: undefined,
    remoteWorkspace,
  };

  assert.deepEqual(getRecentProjects([transient]), [{
    key: remoteWorkspace.workspaceKey,
    root: remoteWorkspace.label,
  }]);
});

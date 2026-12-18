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

test("running and unread counts aggregate under the stable project identity", () => {
  const first = session("first", "C:\\Users\\Alex\\Project", "2026-08-12T00:00:00.000Z");
  const second = session("second", "c:/users/alex/project/", "2026-08-13T00:00:00.000Z");

  const activity = getProjectActivity(
    [first, second],
    new Set(["first", "second"]),
    new Set(["second"]),
  );

  assert.deepEqual(activity.get(first.projectKey), { running: 2, unread: 1 });
  assert.equal(activity.size, 1);
  assert.deepEqual(sessionsForProject([first, second], first.projectKey), [first, second]);
});

const remoteWorkspace = {
  workspaceKey: "remote:ssh:build.test:2222:Ada:/srv/Repo",
  label: "Ada@build.test:/srv/Repo",
  command: "ssh Ada@build.test -p 2222",
  cwd: "/srv/Repo",
  host: "build.test",
  port: 2222,
  username: "Ada",
};

test("a promoted remote and its anchor-only siblings share a group, not the local project", () => {
  const anchor = "/agent/remote-workspaces/abc123";
  const local = session("local", remoteWorkspace.cwd, "2026-08-12T00:00:00.000Z");
  const parent = { ...local, id: "remote", cwd: anchor, projectRoot: undefined, projectKey: undefined, remoteWorkspace };
  const child = { ...parent, id: "child", modified: "2026-08-13T00:00:00.000Z", remoteWorkspace: undefined };
  const sessions = [child, local, parent];
  const key = remoteWorkspace.workspaceKey;
  assert.deepEqual(getRecentProjects(sessions), [
    { key, root: remoteWorkspace.label },
    { key: local.projectKey, root: local.cwd },
  ]);
  assert.deepEqual(sessionsForProject(sessions, key), [child, parent]);
  const activity = getProjectActivity(sessions, new Set([child.id]), new Set([local.id, parent.id]));
  assert.equal(activity.size, 2);
  assert.deepEqual(activity.get(key), { running: 1, unread: 1 });
  assert.deepEqual(activity.get(local.projectKey), { running: 0, unread: 1 });
});

test("a descriptor does not turn a shared ordinary cwd into a remote anchor", () => {
  const local = session("local", remoteWorkspace.cwd, "2026-08-12T00:00:00.000Z");
  const remote = { ...local, id: "remote", remoteWorkspace, projectKey: remoteWorkspace.workspaceKey, projectRoot: remoteWorkspace.label };
  assert.deepEqual(sessionsForProject([remote, local], local.projectKey), [local]);
  assert.equal(getRecentProjects([remote, local]).length, 2);
});

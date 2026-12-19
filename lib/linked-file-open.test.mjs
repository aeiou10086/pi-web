import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { resolveLinkedFilePath } = await jiti.import("./linked-file-open.ts");

const absolute = "/tmp/a #.md";
const originalUrl = "/api/files/tmp/a%20%23.md?type=meta&sessionId=s1";
const fallbackUrl = "/api/files/repo/tmp/a%20%23.md?type=meta&sessionId=s1";

for (const [statuses, expected] of [
  [[200], absolute],
  [[403, 200], `/repo${absolute}`],
  [[404, 200], `/repo${absolute}`],
  [[404, 404], absolute],
  [[500], absolute],
]) {
  test(`same-origin file metadata ${statuses}: prefer the accessible absolute file`, async (t) => {
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url) => {
      calls.push(url);
      return new Response(null, { status: statuses[calls.length - 1] });
    });
    assert.equal(await resolveLinkedFilePath(absolute, "/repo", "s1"), expected);
    assert.deepEqual(calls, [originalUrl, fallbackUrl].slice(0, statuses.length));
  });
}

test("same-origin SSH links stay anchored without a local metadata probe, even before a session exists", async (t) => {
  const cwd = "/agent/remote-workspaces/0123456789abcdef";
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null));
  for (const sessionId of [undefined, "bound"]) {
    assert.equal(await resolveLinkedFilePath(absolute, cwd, sessionId), cwd + absolute);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("does not probe unambiguous paths or allow a fallback outside cwd", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null));
  for (const path of ["/repo/file", "file", "//server/share", "/../file"]) {
    assert.equal(await resolveLinkedFilePath(path, "/repo"), path);
  }
  assert.equal(await resolveLinkedFilePath(absolute), absolute);
  assert.equal(fetch.mock.callCount(), 0);
});

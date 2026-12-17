import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { resolveLinkedFilePath } = await jiti.import("./linked-file-open.ts");

function apiPath(filePath) {
  return `/api/files/${filePath.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")}?type=meta`;
}

test("keeps paths already inside cwd without probing", async () => {
  let fetches = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetches += 1;
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  try {
    const path = await resolveLinkedFilePath("/home/me/project/a.ts", "/home/me/project");
    assert.equal(path, "/home/me/project/a.ts");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("prefers the absolute reading when it exists", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (input) => {
    const url = String(input);
    calls.push(url);
    return Promise.resolve(new Response(null, { status: url === apiPath("/tmp/report.md") ? 200 : 404 }));
  };
  try {
    const path = await resolveLinkedFilePath("/tmp/report.md", "/home/me/project");
    assert.equal(path, "/tmp/report.md");
    assert.deepEqual(calls, [apiPath("/tmp/report.md")]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("falls back to the cwd-relative reading when only it exists", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (input) => {
    const url = String(input);
    calls.push(url);
    return Promise.resolve(new Response(null, {
      status: url === apiPath("/home/me/project/tmp/report.md") ? 200 : 404,
    }));
  };
  try {
    const path = await resolveLinkedFilePath("/tmp/report.md", "/home/me/project");
    assert.equal(path, "/home/me/project/tmp/report.md");
    assert.deepEqual(calls, [apiPath("/tmp/report.md"), apiPath("/home/me/project/tmp/report.md")]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("returns the absolute path when neither candidate exists", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(new Response(null, { status: 404 }));
  try {
    const path = await resolveLinkedFilePath("/tmp/missing.md", "/home/me/project");
    assert.equal(path, "/tmp/missing.md");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("returns the absolute path when the candidate is already inside cwd", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => {
    fetches += 1;
    return Promise.resolve(new Response(null, { status: 200 }));
  };
  try {
    const path = await resolveLinkedFilePath("/home/me/project/sub/a.ts", "/home/me/project");
    assert.equal(path, "/home/me/project/sub/a.ts");
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

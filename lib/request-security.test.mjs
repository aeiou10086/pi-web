import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const originalEnv = process.env;
let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "hosts-"));
  process.env = { ...originalEnv, PI_CODING_AGENT_DIR: dir, PI_WEB_ALLOWED_HOSTS: "", PI_WEB_HOSTNAME: "", PI_WEB_ALLOWED_HOSTS_FILE: "" };
});
after(() => {
  process.env = originalEnv;
  rmSync(dir, { recursive: true, force: true });
});
async function loadSubject() {
  return jiti.import("./request-security.ts");
}

test("runtime hostnames use the existing host and origin checks and refresh after five seconds", async (t) => {
  const { isApiRequestAllowed } = await loadSubject();
  const saved = process.env;
  process.env = { ...saved, PI_WEB_ALLOWED_HOSTS: "env.example" };
  t.after(() => { process.env = saved; });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const request = (host, headers = {}) => new Request("https://localhost/api/test", {
    headers: { host, origin: `https://${host}`, ...headers },
  });
  const file = join(dir, "pi-web-allowed-hosts");
  const allowed = request("extra.example:8443");
  assert.equal(isApiRequestAllowed(allowed), false);
  writeFileSync(file, "# comment\r\n Extra.Example # note\r\n*.wild.example\nbad.example/path\n");
  now += 5_000;
  assert.equal(isApiRequestAllowed(allowed), true);
  assert.equal(isApiRequestAllowed(allowed, []), false);
  assert.equal(isApiRequestAllowed(request("env.example")), true);
  for (const host of ["sub.extra.example", "sub.wild.example", "bad.example", "note"]) {
    assert.equal(isApiRequestAllowed(request(host)), false);
  }
  assert.equal(isApiRequestAllowed(request("extra.example", { origin: "https://env.example" })), false);
  assert.equal(isApiRequestAllowed(request("extra.example", { "sec-fetch-site": "cross-site" })), false);
  rmSync(file);
  now += 4_999;
  assert.equal(isApiRequestAllowed(allowed), true);
  now++;
  assert.equal(isApiRequestAllowed(allowed), false);
  process.env.PI_WEB_ALLOWED_HOSTS_FILE = join(dir, "custom");
  writeFileSync(process.env.PI_WEB_ALLOWED_HOSTS_FILE, "custom.example");
  assert.equal(isApiRequestAllowed(request("custom.example")), true);
});

test("allows same-origin and non-browser API requests", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "sec-fetch-site": "same-origin",
    },
  })), true);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: { host: "localhost:30141" },
  })), true);
});

test("allows LAN same-origin requests when Next.js uses an internal localhost URL", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "192.168.32.7:30141",
      origin: "http://192.168.32.7:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), true);
});

test("allows IPv6 and an explicitly configured hostname", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const ipv6 = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "[::1]:30141",
      origin: "http://[::1]:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  const configured = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "pi-web.internal:30141",
      origin: "http://pi-web.internal:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(ipv6), true);
  assert.equal(isApiRequestAllowed(configured, ["pi-web.internal"]), true);
});

test("rejects cross-origin browser API requests", async () => {
  const { isApiRequestAllowed, shouldCheckApiRequestOrigin } = await loadSubject();
  const post = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "https://attacker.example",
      "sec-fetch-site": "cross-site",
    },
  });
  const crossSiteGet = new Request("http://localhost:30141/api/sessions", {
    headers: { host: "localhost:30141", "sec-fetch-site": "cross-site" },
  });
  assert.equal(shouldCheckApiRequestOrigin(post), true);
  assert.equal(isApiRequestAllowed(post), false);
  assert.equal(shouldCheckApiRequestOrigin(crossSiteGet), true);
  assert.equal(isApiRequestAllowed(crossSiteGet), false);
});

test("does not globally trust opaque iframe or alternate loopback origins", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const previewUrl = "http://localhost:30141/api/files/tmp/test.docx?type=preview";
  const opaqueIframe = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "null",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "iframe",
    },
  });
  const alternateLoopback = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "http://127.0.0.1:30141",
      "sec-fetch-site": "cross-site",
    },
  });

  assert.equal(isApiRequestAllowed(opaqueIframe), false);
  assert.equal(isApiRequestAllowed(alternateLoopback), false);
});

test("allows only user-initiated session export document navigations from a PWA", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const navigationHeaders = {
    host: "127.0.0.1:30141",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  };

  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: navigationHeaders },
  )), true);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions",
    { headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, "sec-fetch-dest": "empty" } },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    {
      headers: {
        ...navigationHeaders,
        "sec-fetch-user": "",
      },
    },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { method: "POST", headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, host: "attacker.example:30141" } },
  )), false);
});

test("allows only user-initiated PDF reads from Android Chrome's placeholder", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const pdfUrl = "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=read&v=1";
  // Chrome's data: placeholder opens the link with target=_blank: no Origin
  // or Referer, and the opaque initiator makes it cross-site (#1298).
  const navigationHeaders = {
    host: "pi.tailnet.ts.net",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  };
  const allowed = (url, init = {}) => isApiRequestAllowed(
    new Request(url, { ...init, headers: { ...navigationHeaders, ...init.headers } }),
    ["pi.tailnet.ts.net"],
  );

  assert.equal(allowed(pdfUrl), true);
  assert.equal(allowed("https://pi.tailnet.ts.net/api/files/C%3A/Users/me/Paper%20One.PDF?type=read"), true);
  assert.equal(allowed("https://pi.tailnet.ts.net/api/files/tmp/r%C3%A9sum%C3%A9.pdf?sessionId=s1&type=read"), true);

  for (const url of [
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=download",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=meta",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=watch",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf?type=list&type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/page.html?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/image.svg?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf.html?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf%00?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/project/sample.pdf/?type=read",
    "https://pi.tailnet.ts.net/api/files/home/me/%E0%A4%A.pdf?type=read",
    "https://pi.tailnet.ts.net/api/sessions/x.pdf?type=read",
    "https://pi.tailnet.ts.net/api/filesx/sample.pdf?type=read",
  ]) {
    assert.equal(allowed(url), false, url);
  }

  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-dest": "iframe" } }), false);
  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" } }), false);
  assert.equal(allowed(pdfUrl, { headers: { "sec-fetch-user": "?0" } }), false);
  assert.equal(allowed(pdfUrl, { method: "POST" }), false);
  assert.equal(allowed(pdfUrl, { headers: { host: "attacker.example" } }), false);
});

test("rejects an origin that does not match the external request host", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "192.168.32.7:30141",
      origin: "http://attacker.example",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects DNS rebinding even when browser headers say same-origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/skills/install", {
    method: "POST",
    headers: {
      host: "attacker.example:30141",
      origin: "http://attacker.example:30141",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects missing, malformed, and unconfigured Host headers", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test")), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "localhost@attacker.example:30141" },
  })), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "pi-web.internal:30141" },
  })), false);
});

test("recognizes JSON request content types", async () => {
  const { hasJsonContentType } = await loadSubject();
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/json; charset=utf-8" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/problem+json" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "text/plain" },
  })), false);
});

test("allows a proxy that reports the scheme out-of-band and rewrites Origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  // Azure Dev Tunnels normalizes Host and Origin onto the backend authority
  // but keeps the external scheme in x-forwarded-proto.
  const request = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), true);
});

test("still rejects a foreign origin when a proxy is in front", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const foreignHost = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://attacker.example",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const foreignPort = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30142",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const alternateLoopback = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://127.0.0.1:30141",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });
  const opaque = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "null",
      "x-forwarded-proto": "https",
      "sec-fetch-site": "same-site",
    },
  });

  assert.equal(isApiRequestAllowed(foreignHost), false);
  assert.equal(isApiRequestAllowed(foreignPort), false);
  assert.equal(isApiRequestAllowed(alternateLoopback), false);
  assert.equal(isApiRequestAllowed(opaque), false);
});

test("does not relax the scheme without same-origin proxy evidence", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("https://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);

  request.headers.set("x-forwarded-proto", "https");
  request.headers.set("sec-fetch-site", "same-site");
  assert.equal(isApiRequestAllowed(request), false);
});

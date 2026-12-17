import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

async function loadSubject() {
  return import("./ssh-config.ts");
}

test("parses Host blocks into concrete ssh targets", async () => {
  const { parseSshConfigText, toSshCommand } = await loadSubject();
  const hosts = parseSshConfigText(
    [
      "# comment",
      "Host gpu01",
      "  HostName 10.0.0.5",
      "  User root",
      "  Port 2222",
      "  IdentityFile ~/.ssh/id_ed25519",
      "",
      "Host bastion",
      "  HostName bastion.example.com",
    ].join("\n"),
    { defaultUser: "alice" },
  );

  assert.equal(hosts.length, 2);
  const [gpu01, bastion] = hosts;
  assert.deepEqual(gpu01, {
    alias: "gpu01",
    host: "10.0.0.5",
    port: 2222,
    username: "root",
    identityFile: path.join(homedir(), ".ssh", "id_ed25519"),
  });
  // Missing User falls back to the local username, like ssh does.
  assert.deepEqual(bastion, { alias: "bastion", host: "bastion.example.com", port: 22, username: "alice" });
  assert.equal(toSshCommand(gpu01), `ssh -i ${path.join(homedir(), ".ssh", "id_ed25519")} root@10.0.0.5 -p 2222`);
});

test("applies one Host line to several aliases and keeps first occurrence values", async () => {
  const { parseSshConfigText } = await loadSubject();
  const hosts = parseSshConfigText(
    [
      "Host alpha beta",
      "  HostName shared.example.com",
      "  User deploy",
      "",
      "Host alpha",
      "  User ignored-second-value",
      "  Port 2022",
    ].join("\n"),
    { defaultUser: "alice" },
  );

  assert.deepEqual(hosts.map((host) => host.alias), ["alpha", "beta"]);
  assert.equal(hosts[0]?.username, "deploy");
  assert.equal(hosts[0]?.port, 2022);
  assert.equal(hosts[1]?.host, "shared.example.com");
});

test("skips wildcard and negated Host patterns and handles quoted values", async () => {
  const { parseSshConfigText } = await loadSubject();
  const hosts = parseSshConfigText(
    [
      "Host *",
      "  User wildcard",
      "Host !excluded host?",
      "  Port 999",
      'Host "quoted-host"',
      '  HostName "10.1.1.1"',
      "Host=equals-host",
      "  HostName=10.1.1.2",
    ].join("\n"),
    { defaultUser: "alice" },
  );

  assert.deepEqual(hosts.map((host) => host.alias), ["quoted-host", "equals-host"]);
  assert.equal(hosts[0]?.host, "10.1.1.1");
  assert.equal(hosts[1]?.host, "10.1.1.2");
});

test("follows Include directives so hosts can live in separate files", async () => {
  const { readSshConfigHosts } = await loadSubject();
  const root = await mkdtemp(path.join(tmpdir(), "pi-web-ssh-config-"));
  try {
    const extraDir = path.join(root, "conf.d");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(extraDir);
    await writeFile(
      path.join(extraDir, "work.conf"),
      ["Host workbox", "  HostName work.example.com", "  User worker"].join("\n"),
      "utf8",
    );
    const configPath = path.join(root, "config");
    await writeFile(
      configPath,
      ["Include conf.d/*.conf", "", "Host local", "  HostName local.example.com"].join("\n"),
      "utf8",
    );

    const hosts = readSshConfigHosts(configPath, { defaultUser: "alice" });
    assert.deepEqual(hosts.map((host) => host.alias), ["workbox", "local"]);
    assert.equal(hosts[0]?.host, "work.example.com");
    assert.equal(hosts[1]?.username, "alice");

    const missing = readSshConfigHosts(path.join(root, "nope"));
    assert.deepEqual(missing, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

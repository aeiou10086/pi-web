import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { connectAfter, edits } from './apply-pi-ssh-identity.mjs';

const authError = () => Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' });
function fixture({ agentSuccess = false, keys = ['default'], locked = [], failure, keyFailure } = {}) {
  const attempts = [], reads = [], resolutions = [];
  const parsed = { command: 'ssh dev@fixture.invalid', host: 'fixture.invalid' };
  const client = { marker: 'connected' };
  const code = ts.transpile(`async function run(parsed, authentication) {${connectAfter}\nreturn client;}`, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  });
  const run = runInNewContext(`${code}\nrun`, {
    fingerprint: 'pinned-host-key',
    async connect(target, authentication, fingerprint) {
      assert.equal(target, parsed); assert.equal(fingerprint, 'pinned-host-key');
      attempts.push({ ...authentication });
      if (failure) throw failure;
      if (authentication.privateKey) { if (keyFailure) throw keyFailure; return client; }
      if (agentSuccess) return client;
      throw authError();
    },
    async privateKeyAuthentication(target) {
      reads.push(target.identityFile);
      if (locked.includes(target.identityFile)) throw new Error('locked/missing/invalid');
      return { privateKey: 'fixture-only' };
    },
    webDefaultKeys(command) { resolutions.push(command); return keys; },
  });
  return { run: auth => run(parsed, auth), parsed, client, attempts, reads, resolutions };
}

test('agent success never reads a key; agent auth failure tries defaults without rewriting target', async () => {
  const good = fixture({ agentSuccess: true });
  assert.equal(await good.run({ agent: 'socket' }), good.client); assert.equal(good.resolutions.length, 0);
  const f = fixture(); const before = JSON.stringify(f.parsed);
  assert.equal(await f.run({ agent: 'socket' }), f.client);
  assert.deepEqual(f.reads, ['default']); assert.equal(f.attempts.length, 2);
  assert.equal(JSON.stringify(f.parsed), before);
});

test('explicit identity, cached password, network errors and host-key errors never trigger fallback', async () => {
  for (const kind of ['identity', 'password', 'network', 'hostkey']) {
    const f = fixture({ failure: kind === 'network' ? Error('timeout') : kind === 'hostkey' ? Error('Host key rejected') : undefined });
    if (kind === 'identity') f.parsed.identityFile = '/explicit';
    await assert.rejects(f.run(kind === 'password' ? { password: 'fixture-only' } : {}));
    assert.equal(f.reads.length, 0); assert.equal(f.resolutions.length, 0);
  }
});

test('unavailable/locked defaults and all rejected keys preserve the password flow', async () => {
  for (const options of [{ keys: [] }, { locked: ['default'] }, { keyFailure: authError() }]) {
    const f = fixture(options);
    await assert.rejects(f.run({}), /authentication methods failed/);
  }
  const f = fixture({ keys: ['locked', 'valid'], locked: ['locked'] });
  assert.equal(await f.run({}), f.client); assert.deepEqual(f.reads, ['locked', 'valid']);
  const network = fixture({ keyFailure: Error('network lost') });
  await assert.rejects(network.run({}), /network lost/); assert.equal(network.attempts.length, 2);
});

test('loader transformation converges on the reviewed SDK postimage', () => {
  const installed = readFileSync(new URL('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js', import.meta.url), 'utf8');
  const hash = s => createHash('sha256').update(s).digest('hex');
  let source = installed;
  if (hash(source) === 'e879efb38121b2cb65ef7b51ad2d125c45621c9998e1ccd6f3cdade9b09e4e55') {
    for (const [before, after] of [...edits].reverse()) { assert.equal(source.split(after).length, 2); source = source.replace(after, before); }
  }
  assert.equal(hash(source), '2e70ac3372a837139221b994a99e8430e5ef36efc3dc3b8d21de1fe186bbc461');
  for (const [before, after] of edits) { assert.equal(source.split(before).length, 2); source = source.replace(before, after); }
  assert.equal(hash(source), 'e879efb38121b2cb65ef7b51ad2d125c45621c9998e1ccd6f3cdade9b09e4e55');
});


test('revoking a capability across awaited key/connection work cancels rather than trying another key', async () => {
  for (const when of ['read', 'reject', 'success']) {
    let allowed = true, closed = 0, connects = 0, reads = 0;
    const code = ts.transpile(`async function run() {const parsed = { command: 'fixture' }, authentication = {}; ${connectAfter} return client;}`, {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    });
    const run = runInNewContext(`${code}\nrun`, {
      fingerprint: 'pinned',
      webDefaultKeys: () => allowed ? ['first', 'second'] : [],
      async privateKeyAuthentication() { reads++; if (when === 'read') allowed = false; return { privateKey: 'fixture' }; },
      async connect() {
        connects++;
        if (connects === 1) throw authError();
        allowed = false;
        if (when === 'reject') throw authError();
        return { end() { closed++; } };
      },
    });
    await assert.rejects(run(), /cancelled/);
    assert.equal(reads, 1); assert.equal(connects, when === 'read' ? 1 : 2);
    assert.equal(closed, when === 'success' ? 1 : 0);
  }
});


test('installer changes only the reviewed loader and is idempotent; unknown preimage writes nothing', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-identity-installer-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'patches'));
  for (const file of ['apply-pi-ssh-identity.mjs', 'pi-sdk-patch.mjs']) copyFileSync(new URL(file, import.meta.url), join(dir, 'patches', file));
  const sdk = join(dir, 'node_modules/@earendil-works/pi-coding-agent');
  mkdirSync(join(sdk, 'dist/core/extensions'), { recursive: true });
  writeFileSync(join(sdk, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.10.0' }));
  const file = join(sdk, 'dist/core/extensions/loader.js');
  const installed = readFileSync(new URL('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js', import.meta.url), 'utf8');
  let base = installed;
  for (const [before, after] of [...edits].reverse()) { if (base.includes(after)) base = base.replace(after, before); }
  writeFileSync(file, base);
  const run = () => spawnSync(process.execPath, [join(dir, 'patches/apply-pi-ssh-identity.mjs')], { cwd: dir, encoding: 'utf8' });
  let r = run(); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 updated/);
  const patched = readFileSync(file, 'utf8');
  assert.match(patched, /webSsh \? \{ fsCache: false \}/);
  r = run(); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /0 updated/); assert.equal(readFileSync(file, 'utf8'), patched);
  const foreign = patched + '\n// foreign'; writeFileSync(file, foreign);
  r = run(); assert.notEqual(r.status, 0); assert.match(r.stderr, /Unexpected preimage/); assert.equal(readFileSync(file, 'utf8'), foreign);
});

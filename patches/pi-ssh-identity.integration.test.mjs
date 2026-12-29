// Optional real extension + ssh2 loopback test. No live host, user keys or user
// config. Set PI_SSH_REMOTE_TEST_PACKAGE to the reviewed pi-ssh-remote package.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createJiti } from 'jiti';
import { createEventBus, SessionManager } from '@earendil-works/pi-coding-agent';
import { loadExtensions, clearExtensionCache } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js';
import { extensionHash } from './apply-pi-ssh-identity.mjs';

const packageDir = process.env.PI_SSH_REMOTE_TEST_PACKAGE;
test('reviewed real extension: keyless workspace startup, reload, reconnect and isolated factory cache', {
  skip: !packageDir, timeout: 60000,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-ssh-auth-loopback-'));
  const env = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK };
  process.env.HOME = root; process.env.PI_CODING_AGENT_DIR = join(root, 'agent'); delete process.env.SSH_AUTH_SOCK;
  t.after(() => { for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); });
  const jiti = createJiti(import.meta.url, { alias: { '@': resolve('.') }, fsCache: false });
  const { bindSshWorkspaceAuth } = await jiti.import('../lib/ssh-workspace-auth.ts');
  const { remoteAnchorDir, remoteWorkspaceSessionSeeds } = await jiti.import('../lib/remote-workspace.ts');
  const extPath = join(process.env.PI_CODING_AGENT_DIR, 'npm/node_modules/pi-ssh-remote/index.ts');
  const source = readFileSync(join(packageDir, 'index.ts'));
  assert.equal(createHash('sha256').update(source).digest('hex'), extensionHash);
  mkdirSync(join(root, '.ssh'), { recursive: true }); mkdirSync(join(extPath, '..'), { recursive: true });
  copyFileSync(join(packageDir, 'index.ts'), extPath);
  const require = createRequire(join(packageDir, 'package.json'));
  const ssh2 = require('ssh2');
  symlinkSync(join(require.resolve('ssh2'), '../..'), join(extPath, '../../ssh2'), 'dir');
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  writeFileSync(join(root, '.ssh/id_rsa'), key, { mode: 0o600 });
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
  const fingerprint = createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('hex');
  const publicKey = ssh2.utils.parseKey(key).getPublicSSH();
  const clients = new Set(), readyClients = new Set(); let publicAuth = 0;
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.method !== 'publickey' || !ctx.key.data.equals(publicKey)) return ctx.reject(['publickey']);
      if (ctx.signature && ssh2.utils.parseKey(ctx.key.data).verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
      publicAuth++; ctx.accept();
    });
    client.on('ready', () => { readyClients.add(client); client.on('close', () => readyClients.delete(client)); client.on('session', accept => {
      const session = accept(); session.on('exec', (accept, _reject, info) => {
        assert.match(info.command, /pwd -P|fixture-read/);
        const stream = accept(); stream.write(info.command.includes('fixture-read') ? 'REMOTE_OK\n' : '/work\n'); stream.exit(0); stream.end();
      });
    }); });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { for (const c of clients) c.end(); await new Promise(r => server.close(r)); });
  const port = server.address().port;
  writeFileSync(join(root, '.ssh/config'), `Host fixture\n HostName 127.0.0.1\n User dev\n Port ${port}\n`);
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, 'ssh-remote-known-hosts.json'), JSON.stringify({ [`127.0.0.1:${port}`]: fingerprint }));
  const remote = { command: `ssh dev@127.0.0.1 -p ${port}`, cwd: '/work', host: '127.0.0.1', port, username: 'dev',
    workspaceKey: `remote:ssh:127.0.0.1:${port}:dev:/work` };
  const manager = SessionManager.inMemory(remoteAnchorDir(remote.workspaceKey));
  for (const seed of remoteWorkspaceSessionSeeds(remote)) manager.appendCustomEntry(seed.customType, seed.data);
  const before = JSON.stringify(manager.getEntries());
  let prompts = 0;
  const statuses = new Map();
  const ctx = { sessionManager: manager, mode: 'rpc', hasUI: true,
    ui: { theme: { fg: (_c, s) => s }, setStatus: (k, s) => statuses.set(k, s), notify() {},
      confirm: () => { prompts++; return false; }, input: () => { prompts++; return undefined; }, custom: () => { prompts++; return undefined; } } };
  const load = async (optIn, reason = 'startup', useCache = false, scopedManager = manager) => {
    const bus = createEventBus(); if (optIn) bindSshWorkspaceAuth(bus, scopedManager, remote);
    const { loadExtensionsCached } = await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
    const result = await (useCache ? loadExtensionsCached : loadExtensions)([extPath], manager.getCwd(), bus);
    assert.deepEqual(result.errors, []);
    const ext = result.extensions[0];
    const emit = async (type, reason) => { for (const h of ext.handlers.get(type) ?? []) await h({ type, reason }, ctx); };
    await emit('session_start', reason);
    const tool = ext.tools.get('remote').definition;
    const execute = (args) => tool.execute('fixture', args, undefined, undefined, ctx);
    return { execute, stop: () => emit('session_shutdown', 'shutdown') };
  };
  clearExtensionCache();
  const active = await load(true, 'startup', true);
  let status = await active.execute({ action: 'status' });
  assert.match(status.content[0].text, /tool routing: remote/); assert.equal(prompts, 0);
  const beforeReconnect = publicAuth;
  for (const client of readyClients) client.end();
  for (let i = 0; i < 200 && publicAuth === beforeReconnect; i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(publicAuth > beforeReconnect, 'server close triggers automatic reconnect');
  await active.execute({ action: 'reconnect' });
  const output = await active.execute({ action: 'exec', remoteCommand: 'printf fixture-read', timeout: 2 });
  assert.match(output.content[0].text, /REMOTE_OK/);
  await active.stop();
  const restored = await load(true, 'reload', true);
  assert.match((await restored.execute({ action: 'status' })).content[0].text, /tool routing: remote/);
  await restored.stop();
  assert.equal(prompts, 0); assert.ok(publicAuth >= 3);
  assert.equal(JSON.stringify(manager.getEntries()), before);
  assert.equal(createHash('sha256').update(readFileSync(extPath)).digest('hex'), extensionHash);
  // A cached factory must use the second manager's policy, not the first one's.
  const denied = SessionManager.inMemory(manager.getCwd());
  const deniedStart = await load(true, 'startup', true, denied);
  assert.match((await deniedStart.execute({ action: 'status' })).content[0].text, /disconnected/);
  assert.ok(prompts > 0); await deniedStart.stop();
  const afterDenied = prompts;
  const allowedAgain = await load(true, 'startup', true);
  assert.match((await allowedAgain.execute({ action: 'status' })).content[0].text, /tool routing: remote/);
  assert.equal(prompts, afterDenied); await allowedAgain.stop();
  // Same cached path without this Web session's capability keeps upstream behavior.
  const plain = await load(false, 'startup', true);
  assert.match((await plain.execute({ action: 'status' })).content[0].text, /disconnected/);
  assert.ok(prompts > afterDenied); await plain.stop();
  clearExtensionCache();
  writeFileSync(extPath, source.toString() + '\n// unreviewed change\n');
  const bus = createEventBus(); bindSshWorkspaceAuth(bus, manager, remote);
  const invalid = await loadExtensions([extPath], manager.getCwd(), bus);
  assert.equal(invalid.extensions.length, 0);
  assert.match(invalid.errors[0].error, /Unreviewed pi-ssh-remote source/);
  console.log('loopback: startup/reload/reconnect remote; zero key prompts; pins/file unchanged; plain SDK not opted in');
});

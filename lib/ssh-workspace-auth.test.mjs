import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import { createJiti } from 'jiti';
const jiti = createJiti(import.meta.url);
const workspace = await jiti.import('./remote-workspace.ts');
const { bindSshWorkspaceAuth, SSH_DEFAULT_KEYS } = (() => {
  const { outputText } = ts.transpileModule(readFileSync(new URL('./ssh-workspace-auth.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(`(function(exports, require) {${outputText}\n})`, {})(exports, name => {
    if (name === './ssh-default-identity-policy') return { allowsDefaultSshKeys: () => hosts.length > 0 && !hosts.some(h => h.identityFile) };
    if (name === 'node:os') return { homedir: () => '/fixture-home' };
    if (name === 'node:fs') return { lstatSync: file => files.get(file) };
    return jiti(name);
  });
  return exports;
})();
let hosts = [];
const files = new Map();
const remote = { host: 'fixture.invalid', username: 'dev', port: 2222, cwd: '/work',
  command: 'ssh dev@fixture.invalid -p 2222', workspaceKey: 'remote:ssh:fixture.invalid:2222:dev:/work' };
const make = (pin = remote) => {
  let branch = structuredClone(workspace.remoteWorkspaceSessionSeeds(pin)).map(({ customType, data }) => ({ type: 'custom', customType, data }));
  let cwd = workspace.remoteAnchorDir(remote.workspaceKey);
  const manager = { getCwd: () => cwd, getBranch: () => branch };
  const bus = {};
  bindSshWorkspaceAuth(bus, manager, pin);
  return { resolve: command => Array.from(bus[SSH_DEFAULT_KEYS]?.(command) ?? []), bus, branch,
    setCwd: value => { cwd = value; }, setBranch: value => { branch = value; } };
};
function configure() {
  hosts = [{ ...remote, alias: 'fixture' }];
  files.clear(); files.set('/fixture-home/.ssh/id_ed25519', { isFile: () => true, size: 500 });
}

test('default keys are a session capability, preserve pins and read only default file metadata', () => {
  configure(); const f = make(); const before = JSON.stringify(f.branch);
  assert.deepEqual(f.resolve(remote.command), ['/fixture-home/.ssh/id_ed25519']);
  assert.equal(JSON.stringify(f.branch), before);
  assert.equal(Object.keys(f.bus).length, 0);
  files.set('/fixture-home/.ssh/id_rsa', { isFile: () => false, size: 500 });
  files.set('/fixture-home/.ssh/id_ecdsa', { isFile: () => true, size: 1024 * 1024 + 1 });
  assert.deepEqual(f.resolve(remote.command), ['/fixture-home/.ssh/id_ed25519']);
});

test('no default-key capability for explicit keys or non-workspaces', () => {
  configure(); const bus = {}; bindSshWorkspaceAuth(bus, {}, undefined);
  assert.equal(bus[SSH_DEFAULT_KEYS], undefined);
  const f = make({ ...remote, command: 'ssh -i /explicit dev@fixture.invalid -p 2222' });
  assert.equal(f.bus[SSH_DEFAULT_KEYS], undefined);
});

test('moved/rekeyed/offline/foreign branches and aliases never grant default keys', () => {
  configure(); const f = make();
  for (const command of ['ssh dev@other.invalid -p 2222', 'ssh root@fixture.invalid -p 2222',
    'ssh dev@fixture.invalid -p 2200', 'ssh -i /other dev@fixture.invalid -p 2222', 'invalid']) {
    assert.deepEqual(f.resolve(command), []);
  }
  for (const patch of [{ connected: false }, { version: 2 }, { routeRemoteTools: false },
    { command: 'ssh -i /other dev@fixture.invalid -p 2222' }]) {
    const f = make(); Object.assign(f.branch[0].data, patch);
    assert.deepEqual(f.resolve(remote.command), []);
  }
  for (const patch of [{ cwd: '/elsewhere' }, { identityFile: '/unexpected' },
    { command: 'ssh -i /other dev@fixture.invalid -p 2222' }]) {
    const f = make(); Object.assign(f.branch[1].data, patch);
    assert.deepEqual(f.resolve(remote.command), []);
  }
  const g = make(); g.setCwd('/local'); assert.deepEqual(g.resolve(remote.command), []);
  const b = make(); b.setBranch([]); assert.deepEqual(b.resolve(remote.command), []);
  hosts = []; assert.deepEqual(f.resolve(remote.command), []);
  hosts = [{ ...remote, identityFile: '/configured' }]; assert.deepEqual(f.resolve(remote.command), []);
});

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createJiti } from 'jiti';
const { allowsDefaultSshKeys } = await createJiti(import.meta.url).import('./ssh-default-identity-policy.ts');
const target = { host: 'fixture.invalid', username: 'dev', port: 2222 };
const base = 'Host fixture\n HostName fixture.invalid\n User dev\n Port 2222\n';

test('raw SSH policy rejects explicit, tokenized, wildcard, Match and Include identity settings', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-default-policy-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config');
  const allow = text => { writeFileSync(file, text); return allowsDefaultSshKeys(target, file); };
  assert.equal(allow(base), true);
  assert.equal(allow(base + 'Host other\n IdentityFile /other\n'), true);
  for (const text of [base + ' IdentityFile ~/.ssh/%h_deploy', base + ' IdentityFile none',
    'IdentityFile ~/.ssh/custom\n' + base, base + 'Host *\n IdentityFile /global',
    base + 'Host *.invalid\n IdentityFile /by-hostname', base + 'Host fix*\n IdentityFile /by-alias',
    base + 'Match host fixture.invalid\n IdentityFile /matched', base + 'Include keys.conf',
    base + ' IdentityAgent none', base + ' IdentitiesOnly yes', base + ' PubkeyAuthentication no',
    base + ' PreferredAuthentications password', base + ' CertificateFile /cert',
    base + ' PKCS11Provider /provider', base + 'Host *\n IdentityFile ~/.ssh/%r_%h',
    base + 'Host * # !fixture !fixture.invalid\n IdentityFile ~/.ssh/custom']) {
    assert.equal(allow(text), false, text);
  }
  assert.equal(allow(base + 'Host !fixture !fixture.invalid *\n IdentityFile /excluded'), true);
  assert.equal(allow(base + 'Host !fixture *\n IdentityFile /still-matches-ip'), false);
  assert.equal(allow('Host other\n HostName elsewhere.invalid\n'), false);
  assert.equal(allowsDefaultSshKeys(target, join(dir, 'absent')), false);
  writeFileSync(join(dir, 'other.conf'), 'Host other\n IdentityFile /other');
  assert.equal(allow('Include other.conf\n' + base), true);
  writeFileSync(join(dir, 'other.conf'), 'Host *\n IdentityFile ~/.ssh/%h');
  assert.equal(allow('Include other.conf\n' + base), false);
  writeFileSync(join(dir, 'other.conf'), 'Match user dev\n IdentityFile /match');
  assert.equal(allow('Include other.conf\n' + base), false);
  writeFileSync(join(dir, 'other.conf'), 'Include other.conf');
  assert.equal(allow('Include other.conf\n' + base), false);
  assert.equal(allow('Include keys-*.conf\n' + base), false);
});

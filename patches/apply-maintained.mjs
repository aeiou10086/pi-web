// Manual staging operation after npm ci. All transformations are checked
// on a private copy before any change to the install, including their overlap.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const root = dirname(import.meta.dirname);
if (root !== process.cwd() || root !== realpathSync(root) || process.env.PIWEB_ROLE || process.argv.length !== 2) {
  throw new Error('Only run manually at the root of a stopped, isolated staging install');
}
const scope = 'node_modules/@earendil-works';
const modules = {
  'pi-ai': ['api/azure-openai-responses', 'api/openai-completions', 'api/openai-prompt-cache', 'api/openai-responses', 'api/openai-responses-shared',
    'utils/error-body', 'utils/openrouter-finish-reason', 'utils/provider-retry', 'utils/retry'],
  'pi-agent-core': ['agent-loop'],
  'pi-coding-agent': ['core/agent-session', 'core/compaction/compaction', 'core/compaction/branch-summarization', 'core/extensions/loader'],
};
const patches = ['encrypted-retry', 'retry-stream-ended', 'encrypted-content-strip', 'chat-finish-error',
  'stop-turn-boundary', 'compaction-reasoning', 'compaction-fallback', 'rate-limit',
  'content-filter-retry', 'pool-quota-retry', 'prompt-cache-key', 'ssh-identity'].map(name => `apply-pi-${name}.mjs`);
const files = Object.entries(modules).flatMap(([pkg, names]) => ['package.json', ...names.map(name => `dist/${name}.js`)]
  .map(file => `${scope}/${pkg}/${file}`));
function local(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) throw new Error(`Linked or shared file: ${path}`);
  return readFileSync(path);
}
const work = realpathSync(mkdtempSync(join(tmpdir(), 'pi-preflight-')));
const planned = [];
try {
  for (const pkg of Object.keys(modules)) {
    if (lstatSync(join(root, scope, pkg, scope), { throwIfNoEntry: false })) throw new Error('Unexpected nested SDK; use the pinned npm ci tree');
  }
  const originals = new Map();
  for (const file of files) {
    const target = join(work, file);
    const bytes = local(join(root, file));
    originals.set(file, bytes);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx' });
  }
  mkdirSync(join(work, 'patches'));
  for (const script of ['pi-patch.mjs', 'pi-sdk-patch.mjs', ...patches]) {
    copyFileSync(join(import.meta.dirname, script), join(work, 'patches', script));
  }
  for (const script of patches) execFileSync(process.execPath, [`patches/${script}`], { cwd: work, env: {}, timeout: 10000 });
  for (const [file, before] of originals) {
    const after = readFileSync(join(work, file));
    if (before.equals(after)) continue;
    const path = join(root, file);
    const temp = `${path}.${randomUUID()}.new`;
    writeFileSync(temp, after, { flag: 'wx', mode: lstatSync(path).mode & 0o777 });
    planned.push({ path, temp });
  }
  for (const [file, before] of originals) {
    if (!local(join(root, file)).equals(before)) throw new Error('SDK changed during preflight');
  }
  for (const { temp, path } of planned) renameSync(temp, path);
  console.log(`Pi 1.10.0: ${patches.length} verified, ${planned.length} files updated`);
} finally {
  for (const { temp } of planned) rmSync(temp, { force: true });
  rmSync(work, { recursive: true, force: true });
}

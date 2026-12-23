// Manual candidates for isolated installs only. Never resolve a dependency via
// package exports, the caller's search path, or a symlink (including node_modules).
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = dirname(import.meta.dirname);
const scope = 'node_modules/@earendil-works';
const sdk = `${scope}/pi-coding-agent`;
const ai = `${scope}/pi-ai`;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function checked(relative, directory = false) {
  let path = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.' || part === '..') throw new Error('Invalid path');
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && directory) return false; // absent optional copy, not a dangling link
    const file = !directory && index === parts.length - 1;
    if (!stat || (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) || realpathSync(path) !== path) {
      throw new Error(`Missing or unsafe dependency path: ${path}`);
    }
  }
  return path;
}

function installed(pkg, name) {
  if (!checked(pkg, true)) return false;
  const manifest = JSON.parse(readFileSync(checked(`${pkg}/package.json`), 'utf8'));
  if (manifest.name !== `@earendil-works/${name}` || manifest.version !== '1.10.0') {
    throw new Error(`Unreviewed package or version: ${pkg}`);
  }
  return true;
}

// The two classifier-only edits commute; accept no other compositions.
export const retry = {
  throttle: '16ff9c9d7f51e5443b0495ad4155c1c7474b34420b309d372b049c0ac3245412',
  sessionThrottle: '58b2d61f9be6cd43a4324e56209a72b89674abd3c023e906d6faba7d489deab8',
  base: '63aa19ba9d4ccfea40b329747a5be0ec384b28a678579c393c4f1120dc5caa05',
  encrypted: 'ef7068fb75bd0be7e35aa8d5b7d0c0935d6e21d28652af933ba1897689dfda3c',
  ended: '56e1f109822628e65872ced9cb718f40b07cf9007013f10eb51f51d2aea86a8a',
  both: '0345074d57600f4522b91363474a2999f5fe8359af25f96a3b22eb95c6c2c651',
  bothWithContentFilter: 'c51843ca48cacea077412e89c1d78a4c3fa727acdc1fa569bb144f893e550586',
  throttleWithContentFilter: '5f0f77a18d06b2b2d47163c8c43ab6297f49600e301d0d1172f23df569f7c28c',
  poolQuotaNoThrottle: 'd1aca82e0eb964fb61520d62b3e8ccf44606279783c0347848222fe37e896d02',
  poolQuota: 'a7083ed87769756b6878bcec9a88fed2db87bc94fa490a7452085af31db8b23b',
};

export const errorBody = pin('utils/error-body.js', '801ecb214fdd46b059454c515f09624c3c968eb669722dcec846b79017bd04f2');

export function pin(file, digest) {
  return { file, images: [[digest, digest]] };
}

export function replaceOnce(text, from, to) {
  if (text.split(from).length !== 2) throw new Error('Missing or ambiguous patch anchor');
  return text.replace(from, () => to);
}

export function apply(aiFiles, sdkFiles = []) {
  if (process.cwd() !== root || realpathSync(root) !== root || process.argv.length !== 2) {
    throw new Error('Run from the isolated project root, without arguments');
  }
  const hasSdk = installed(sdk, 'pi-coding-agent');
  if (!hasSdk && sdkFiles.length) throw new Error('Missing pi-coding-agent');
  const copies = [ai, `${sdk}/${ai}`].filter(pkg => installed(pkg, 'pi-ai'));
  if (!copies.length) throw new Error('Missing pi-ai');

  const plans = [];
  function preflight(pkg, { file, images, transform }) {
    const relative = `${pkg}/dist/${file}`;
    const bytes = readFileSync(checked(relative));
    const before = hash(bytes);
    // Exact allowed transitions only. A self pair pins a read-only dependency.
    if (images.some(([, after]) => after === before)) return;
    const edge = images.find(([from]) => from === before);
    if (!edge) throw new Error(`Unreviewed preimage: ${relative}`);
    const updated = transform(bytes.toString('utf8'));
    if (hash(updated) !== edge[1]) throw new Error(`Unexpected postimage: ${relative}`);
    plans.push({ relative, before, updated });
  }
  for (const copy of copies) for (const spec of aiFiles) preflight(copy, spec);
  for (const spec of sdkFiles) preflight(sdk, spec);

  // Preflight all copies before writing any; never truncate a dependency in place.
  for (const { relative, before, updated } of plans) {
    const path = checked(relative);
    if (hash(readFileSync(path)) !== before) throw new Error(`Changed during preflight: ${relative}`);
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, updated, { flag: 'wx', mode: lstatSync(path).mode & 0o777 });
    try {
      renameSync(temp, path);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
  }
  console.log(`Verified ${copies.length} pi-ai copy/copies; updated ${plans.length} file(s).`);
}

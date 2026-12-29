// Web-only in-memory adaptation of the reviewed external SSH extension. Neither
// the external package nor the saved SSH commands/identity pins are rewritten.
import { apply } from './pi-sdk-patch.mjs';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const extensionHash = '9484cb4fc03b8cd69ce305419d8fed42fe27c409cec9109cdcc9fecd017d5180';
export const factoryBefore = 'export default function sshRemoteExtension(pi: ExtensionAPI) {';
export const factoryAfter = 'export default function sshRemoteExtension(pi: ExtensionAPI, webDefaultKeys: (command: string) => readonly string[]) {';
export const connectBefore = '    const client = await connect(parsed, authentication, fingerprint);';
export const connectAfter = `    let client: SshClient | undefined;
    let webKeyUsed: string | undefined;
    try {
      client = await connect(parsed, authentication, fingerprint);
    } catch (error) {
      // Preserve explicit -i and successful agent/password authentication. Only
      // a Web-authorized, keyless workspace may try the usual default keys.
      if (parsed.identityFile || authentication.password || !/authentication methods failed|authentication failure/i.test((error as Error).message)) throw error;
      for (const identityFile of webDefaultKeys(parsed.command)) {
        if (!webDefaultKeys(parsed.command).includes(identityFile)) throw new Error("SSH default-key authentication was cancelled");
        let keyAuthentication: SshAuthentication;
        try { keyAuthentication = await privateKeyAuthentication({ ...parsed, identityFile }); }
        catch { continue; } // Missing, invalid or locked keys don't add a dialog.
        if (!webDefaultKeys(parsed.command).includes(identityFile)) throw new Error("SSH default-key authentication was cancelled");
        try {
          client = await connect(parsed, keyAuthentication, fingerprint);
          if (!webDefaultKeys(parsed.command).includes(identityFile)) {
            client.end(); client = undefined;
            throw new Error("SSH default-key authentication was cancelled");
          }
          webKeyUsed = identityFile;
          break;
        }
        catch (keyError) {
          if (!/authentication methods failed|authentication failure/i.test((keyError as Error).message)) throw keyError;
        }
      }
      if (!client) throw error;
    }`;

export const stateBefore = '      const state = { ...parsed, client, cwd: resolved, ...(unavailableCwd ? { unavailableCwd } : {}) };';
export const stateAfter = `      if (webKeyUsed && !webDefaultKeys(parsed.command).includes(webKeyUsed)) {
        throw new Error("SSH default-key authentication was cancelled");
      }
${stateBefore}`;

const gate = `    const auth = eventBus?.[Symbol.for("pi-web:ssh-default-keys:v1")];
    const webSsh = typeof auth === "function" && pathsEqual(extensionPath,
        path.join(getAgentDir(), "npm/node_modules/pi-ssh-remote/index.ts"));
    const cacheKey = webSsh ? extensionPath + ":pi-web-ssh-auth-v1" : extensionPath;
    const bind = factory => webSsh ? api => factory(api, auth) : factory;`;
const evaluation = `    let module;
    if (webSsh) {
        const source = fs.readFileSync(extensionPath, "utf8");
        if (createHash("sha256").update(source).digest("hex") !== ${JSON.stringify(extensionHash)}) {
            throw new Error("Unreviewed pi-ssh-remote source; Web SSH authentication adaptation needs review");
        }
        const updated = source.replace(${JSON.stringify(factoryBefore)}, ${JSON.stringify(factoryAfter)})
            .replace(${JSON.stringify(connectBefore)}, ${JSON.stringify(connectAfter)})
            .replace(${JSON.stringify(stateBefore)}, ${JSON.stringify(stateAfter)});
        const evaluated = await jiti.evalModule(updated, { filename: canonicalizePath(extensionPath), async: true, forceTranspile: true });
        module = evaluated.default;
    } else {
        module = await jiti.import(canonicalizePath(extensionPath), { default: true });
    }`;
export const edits = [
  ['import * as fs from "node:fs";', 'import * as fs from "node:fs";\nimport { createHash } from "node:crypto";'],
  ['async function loadExtensionModule(extensionPath, cacheToken) {', 'async function loadExtensionModule(extensionPath, cacheToken, eventBus) {\n' + gate],
  ['        moduleCache: false,\n        ...resolutionOptions,', '        moduleCache: false,\n        ...resolutionOptions,\n        ...(webSsh ? { fsCache: false } : {}),'],
  ['const cachedFactory = extensionCache.get(extensionPath);', 'const cachedFactory = extensionCache.get(cacheKey);'],
  ['            return cachedFactory;', '            return bind(cachedFactory);'],
  ['    const module = await jiti.import(canonicalizePath(extensionPath), { default: true });', evaluation],
  ['        extensionCache.set(extensionPath, factory);', '        extensionCache.set(cacheKey, factory);'],
  ['    return factory;\n}', '    return bind(factory);\n}'],
  ['const factory = await loadExtensionModule(resolvedPath, cacheToken);', 'const factory = await loadExtensionModule(resolvedPath, cacheToken, eventBus);'],
];

// Exact reviewed SDK preimage; evalModule retains the SDK's own aliases and the
// external extension's dependency resolution. Opt-in is per bus, including reload.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) apply('pi-coding-agent', [{
  file: 'core/extensions/loader.js',
  before: '2e70ac3372a837139221b994a99e8430e5ef36efc3dc3b8d21de1fe186bbc461',
  after: 'e879efb38121b2cb65ef7b51ad2d125c45621c9998e1ccd6f3cdade9b09e4e55',
  edits,
}]);

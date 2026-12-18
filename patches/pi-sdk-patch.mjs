import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = realpathSync(join(import.meta.dirname, ".."));
const scope = "node_modules/@earendil-works";
const sdk = `${scope}/pi-coding-agent`;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

function localFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path) {
    throw new Error(`Refusing linked/shared dependency: ${path}`);
  }
  return readFileSync(path);
}

// Validate every copy and every postimage before replacing even one file.
export function apply(pkg, changes) {
  const copies = [`${scope}/${pkg}`];
  const nested = `${sdk}/${scope}/${pkg}`;
  if (pkg === "pi-agent-core" && lstatSync(join(root, nested), { throwIfNoEntry: false })) {
    copies.push(nested);
  }
  const plans = [];
  for (const copy of copies) {
    const manifest = JSON.parse(localFile(join(root, copy, "package.json")));
    if (manifest.name !== `@earendil-works/${pkg}` || manifest.version !== "1.10.0") {
      throw new Error(`Expected @earendil-works/${pkg}@1.10.0 in ${copy}`);
    }
    for (const { file, before, after, edits, withChat, withRateLimit } of changes) {
      const path = join(root, copy, "dist", file);
      const bytes = localFile(path);
      const digest = hash(bytes);
      if (digest === after || digest === withChat?.after || digest === withRateLimit) continue;
      const combined = digest === withChat?.before;
      if (!combined && digest !== before) throw new Error(`Unexpected preimage: ${path} (${digest})`);
      let text = bytes.toString("utf8");
      for (const [from, to, count = 1] of edits) {
        const parts = text.split(from);
        if (parts.length !== count + 1) throw new Error(`Unexpected anchor in ${file}: ${from}`);
        text = parts.join(to);
      }
      if (hash(text) !== (combined ? withChat.after : after)) throw new Error(`Unexpected postimage: ${file} (${hash(text)})`);
      plans.push({ path, text });
    }
  }
  for (const { path, text } of plans) {
    const temp = `${path}.${process.pid}.new`;
    writeFileSync(temp, text, { flag: "wx" });
    renameSync(temp, path);
  }
  console.log(`${pkg}@1.10.0: ${copies.length * changes.length} verified, ${plans.length} updated`);
}

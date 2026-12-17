// Apply only in the current staging checkout, after dependency installation.
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const packages = [
  "node_modules/@earendil-works/pi-agent-core",
  "node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core",
].filter((pkg) => existsSync(join(root, pkg)));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const before = "75da7290cd348c070328de834a810503d00fd5ff1ea2cc204786fb498bd046df";
const after = "c2cf4f81a7a3247301c8137aa076b22d1509f9f5e5a8d03dc07e376d2207e0a1";

const edits = [
  [
    `    // Outer loop: continues when queued follow-up messages arrive after agent would stop
    while (true) {`,
    `    // Outer loop: continues when queued follow-up messages arrive after agent would stop
    turns: while (true) {`,
  ],
  [
    `            if (lastCompletedTurn) {
                const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
                if (nextTurnSnapshot) {`,
    `            if (lastCompletedTurn) {
                // Do not begin a new turn (including compaction) after Stop.
                if (signal?.aborted)
                    break turns;
                const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
                if (signal?.aborted)
                    break turns;
                if (nextTurnSnapshot) {`,
  ],
  [
    `                if (pendingMessages.length === 0) {
                    pendingMessages = (await config.getSteeringMessages?.()) || [];
                }
                await emit({ type: "turn_start" });`,
    `                if (pendingMessages.length === 0) {
                    pendingMessages = (await config.getSteeringMessages?.()) || [];
                }
                if (signal?.aborted)
                    break turns;
                await emit({ type: "turn_start" });`,
  ],
  [
    `            await emit({ type: "turn_end", message, toolResults });
            if (decision?.action === "end") {
                await emit({ type: "agent_end", messages: newMessages });
                return;
            }`,
    `            await emit({ type: "turn_end", message, toolResults });
            if (signal?.aborted || decision?.action === "end")
                break turns;`,
  ],
  [
    `        // Agent would stop here. Check for follow-up messages.
        const followUpMessages = (await config.getFollowUpMessages?.()) || [];`,
    `        // Agent would stop here. Check for follow-up messages only if not stopped.
        if (signal?.aborted)
            break;
        const followUpMessages = (await config.getFollowUpMessages?.()) || [];`,
  ],
];

if (!packages.length) throw new Error("Pi agent core is not installed.");
const plans = packages.map((pkg) => {
  const target = join(root, pkg, "dist/agent-loop.js");
  const version = JSON.parse(readFileSync(join(root, pkg, "package.json"), "utf8")).version;
  if (version !== "0.87.1") throw new Error("Pi version changed; review the Stop patch before applying.");
  if (!realpathSync(target).startsWith(root + sep) || statSync(target).nlink !== 1) {
    throw new Error("Refusing a shared/external dependency path.");
  }
  const original = readFileSync(target, "utf8");
  if (hash(original) === after) return null;
  if (hash(original) !== before) throw new Error("Unexpected Pi agent core source; no files changed.");
  let updated = original;
  for (const [from, to] of edits) {
    if (updated.split(from).length !== 2) throw new Error("Unexpected Stop patch anchor; no files changed.");
    updated = updated.replace(from, to);
  }
  if (hash(updated) !== after) throw new Error(`Stop patch verification failed; no files changed (${hash(updated)}).`);
  return { target, updated };
});
for (const plan of plans) if (plan) writeFileSync(plan.target, plan.updated);
console.log(`Stop turn-boundary patch: ${packages.length} copies verified, ${plans.filter(Boolean).length} updated.`);

import { apply } from "./pi-sdk-patch.mjs";

apply("pi-agent-core", [{
  file: "agent-loop.js",
  before: "804c6b15e67f265cb1fe5f09b4e0c7a3fd502e3e5f086ae0378ca6864436b75e",
  after: "0ee2b835ac7ed34539d2d11629a155c80c16971a60a9668178b763b2fe9c2133",
  edits: [
    [
      `    while (true) {
        let hasMoreToolCalls = true;`,
      `    turns: while (true) {
        let hasMoreToolCalls = true;`,
    ],
    [
      `                const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);`,
      `                if (signal?.aborted) break turns;
                const nextTurnSnapshot = await config.prepareNextTurn?.(lastCompletedTurn);
                if (signal?.aborted) break turns;`,
    ],
    [
      `                await emit({ type: "turn_start" });`,
      `                if (signal?.aborted) break turns;
                await emit({ type: "turn_start" });`,
    ],
    [
      `            if (decision?.action === "end") {`,
      `            if (signal?.aborted || decision?.action === "end") {`,
    ],
    [
      `        const followUpMessages = (await config.getFollowUpMessages?.()) || [];`,
      `        if (signal?.aborted) break;
        const followUpMessages = (await config.getFollowUpMessages?.()) || [];`,
    ],
  ],
}]);

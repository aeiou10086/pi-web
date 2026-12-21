import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { bindTaskCompletion } = await createJiti(import.meta.url).import("./task-completion.ts");

test("task completion bus sends the final name and preserves an explicit clear", () => {
  const bus = createEventBus();
  const completion = bindTaskCompletion(bus);
  let hosted = false;
  bus.emit("pi-web/v1/task-idle-probe", () => { hosted = true; });
  assert.equal(hosted, true);
  const events = [];
  bus.on("pi-web/v1/task-idle", (event) => events.push(event));
  completion.idle("fixture-session", "YUE-SWARM");
  completion.idle("fixture-session", "Renamed before completion");
  completion.idle("fixture-session", undefined);
  assert.deepEqual(events, [
    { sessionId: "fixture-session", sessionName: "YUE-SWARM" },
    { sessionId: "fixture-session", sessionName: "Renamed before completion" },
    { sessionId: "fixture-session", sessionName: undefined },
  ]);
  assert.equal(Object.hasOwn(events.at(-1), "sessionName"), true);
  let stops = 0;
  bus.on("pi-web/v1/task-stop", () => { stops++; });
  completion.stop();
  assert.equal(stops, 1);
});

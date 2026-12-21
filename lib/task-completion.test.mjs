import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { bindTaskCompletion } = await createJiti(import.meta.url).import("./task-completion.ts");

test("task completion bus sends the final name/title and preserves explicit clears", () => {
  const bus = createEventBus();
  const completion = bindTaskCompletion(bus);
  let hosted = false;
  bus.emit("pi-web/v1/task-idle-probe", () => { hosted = true; });
  assert.equal(hosted, true);
  const events = [];
  bus.on("pi-web/v1/task-idle", (event) => events.push(event));
  completion.idle("fixture-session", "YUE-SWARM", "YUE-SWARM");
  completion.idle("fixture-session", "Renamed before completion", "Renamed before completion");
  completion.idle("fixture-session", undefined, "First user title");
  completion.idle("fixture-session", undefined, undefined);
  completion.idle("legacy-caller", "Name only");
  assert.deepEqual(events, [
    { sessionId: "fixture-session", sessionName: "YUE-SWARM", displayTitle: "YUE-SWARM" },
    { sessionId: "fixture-session", sessionName: "Renamed before completion", displayTitle: "Renamed before completion" },
    { sessionId: "fixture-session", sessionName: undefined, displayTitle: "First user title" },
    { sessionId: "fixture-session", sessionName: undefined, displayTitle: undefined },
    { sessionId: "legacy-caller", sessionName: "Name only", displayTitle: undefined },
  ]);
  for (const event of events) {
    for (const field of ["sessionId", "sessionName", "displayTitle"]) {
      assert.equal(Object.hasOwn(event, field), true, field);
    }
  }
  let stops = 0;
  bus.on("pi-web/v1/task-stop", () => { stops++; });
  completion.stop();
  assert.equal(stops, 1);
});

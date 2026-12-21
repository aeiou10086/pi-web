import type { createEventBus } from "@earendil-works/pi-coding-agent";

/**
 * One bus per session, before its extensions load. A settled SDK run can
 * still have children at work. Only the wrapper knows when the top-level
 * task is idle; only a loaded extension decides whether to announce it.
 * No transcript or native delivery code crosses this boundary. The final idle
 * event carries the current explicit session name, never an earlier title snapshot.
 */
export function bindTaskCompletion(bus: ReturnType<typeof createEventBus>) {
  bus.on("pi-web/v1/task-idle-probe", (ack) => {
    // pi's in-process EventBus dispatches synchronously, including on reload.
    if (typeof ack === "function") ack();
  });
  return {
    idle: (sessionId: string, sessionName?: string) => bus.emit("pi-web/v1/task-idle", { sessionId, sessionName }),
    stop: () => bus.emit("pi-web/v1/task-stop", undefined),
  };
}

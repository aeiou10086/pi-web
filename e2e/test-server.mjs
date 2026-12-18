import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";

// Only signal our own unreaped ChildProcess. On macOS pin the birth and
// verify the owner, Next title and directory at each termination attempt.
export function serverStopper(server, root) {
  const birth = () => execFileSync("ps", ["-p", String(server.pid), "-o", "uid=,lstart="], { encoding: "utf8" }).trim();
  const original = process.platform === "darwin" ? birth() : null;
  function stopChild(signal) {
    if (server.exitCode !== null || server.signalCode !== null) return;
    if (original) {
      const read = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
      const pid = String(server.pid);
      assert.equal(original.split(/\s+/)[0], String(process.getuid()));
      assert.match(read("ps", ["-p", pid, "-o", "command="]), /^next-server(?: \(v[\w.+-]+\))?$/);
      assert.ok(read("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"]).split("\n").includes(`n${root.replace(/\/$/, "")}`));
      assert.equal(birth(), original);
    }
    server.kill(signal);
  }
  return stopChild;
}

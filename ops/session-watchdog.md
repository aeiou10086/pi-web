# SSH training observer → Pi Web notification

This is an opt-in companion to the local blue/green controller, not a browser timer or a remote webhook. The observer makes **read-only** SSH samples. It never runs a training command, edits a queue or releases resources. An idle Pi Web session receives a `pi-web:watchdog-notification` via `sendCustomMessage(..., { triggerTurn: true })`, not a synthetic user prompt. The awakened agent retains its existing session tools and instructions: this is not a read-only agent sandbox or authorization to perform new actions.

## Install on the controller (macOS, Python 3.9+ with zoneinfo)

Use a private `~/.piweb/watchdog/` directory. Install `ops/session_watchdog.py` and `ops/watchdog_events.py` there from the release that is running. For each SSH picker session, create a mode-0700 `<role>/<session UUID>` under that directory, and a private `config.json` there. Never put real subscriptions, keys, passwords or receipts in the repository. Example with fictitious values:

```json
{
  "role": "prod", "session": "00000000-0000-7000-8000-000000000001", "run": "experiment-v1",
  "host": "dev@cluster.invalid", "identity": "~/.ssh/id_ed25519",
  "workspace": "remote:ssh:cluster.invalid:22:dev:/project",
  "source": "/shared/project/reports/train", "lanes": {"A": [2, 6], "B": [3, 8]},
  "groups": {"pair": ["A", "B"]}, "stale_seconds": 600,
  "timezone": "Asia/Shanghai", "daily_hour": 9
}
```

`workspace` is the original pinned SSH picker key, not the report directory. Use an already verified host key, port 22 and noninteractive authentication. The session must be a persisted main session. `PIWEB_ROLE` must match the subscription. The observer reads the existing role password in memory and connects only to the corresponding loopback API, with no redirects or proxies. No SSH credentials are sent to Pi Web.

Run `python3 -B ~/.piweb/watchdog/session_watchdog.py prod SESSION_ID --probe` first. This reads `progress.json` and each lane's `state.json` remotely, prints only heartbeat ages and event types, and sends nothing. Schedule the same command **without** `--probe` using an absolute Python path in a per-login LaunchAgent (`RunAtLoad`, `StartInterval=60`). Keep the installed scripts outside the rotating worktrees. The Mac must be awake, logged in and able to reach Pi Web and SSH. The next tick reconciles persistent milestones after downtime; it cannot reconstruct a transient failure that vanished between observations.

## Events, retries and operations

- Normal samples do not contact the model. The observer reads structured train states, not log text or commands. One incident per stop/pause/outage until recovery; first verified checkpoint per table (multiples of ten through 500); audited table completion (`verified_step=500`), queue, configured groups, all complete. A terminal lane without the required evidence gets an audit alert. A frozen dashboard cannot suppress a reported stop. Daily reports use the configured local hour, with no initial backfill; completion silences future polls after the outbox drains.
- `state.json` stores event state, pending events, a fixed in-flight batch, attempts and acknowledgments under a nonblocking file lock. A private `pending.json` supplies the exact bytes referenced by the request digest. Busy, waiting, or unreachable sessions keep their pending batch. Identical retries check persisted custom messages across restart instead of appending another prompt. `recorded` means delivery, **not** success. A later idle check marks `answered` for a nonempty final reply, not proof any job succeeded. An incomplete/interrupted reply is marked `review` and raises a best-effort local alert; inspect the session and external checkpoints before manually continuing. Unacknowledged delivery also requests desktop attention on attempt 11. A recorded batch unresolved after 10 minutes and new faults queued behind a pending batch raise separate local reminders. There is no automatic replay of uncertain training operations.
- Create `PAUSED` inside the subscription directory to pause future polling and delivery; this does not cancel an already running agent or job. Remove that flag to resume. To retire, unload its LaunchAgent and preserve state for audit. Do not reset a subscription to fix a failed delivery; inspect the original ticket, acknowledgment, session and source first. For a new run, retire the previous subscription and archive its state before provisioning a new `run` identifier. Rollback to a build without this command requires pausing the observer.

Tests: `python3 -B ops/watchdog_events.test.py`, `python3 -B ops/session_watchdog.test.py`, `node --experimental-strip-types --test lib/watchdog-ticket.integration.test.mjs` (isolated SDK/faux model; no live SSH or credentials).

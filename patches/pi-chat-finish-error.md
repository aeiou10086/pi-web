# Pi 0.87.1: recover one interrupted Chat Completions turn

Some gateways close a stream with an explicit `choices[0].finish_reason: "error"` after streaming output. This is neither a successful stop nor a missing finish reason. Keep the failure in raw history. For a bare error after only text/thinking, let `AgentSession` use its own abortable backoff and context omission to continue the **same** turn once. No second user prompt or tool resubmission is generated. The retry must also fit the session's configured budget. A second consecutive bare error stops even when the configured budget is 100. No changes to summarization, prompt caching, billing rates, or other transient retry classes.

Choice-level error/refusal hints and distinct native error reasons must not be discarded then treated as a bare error. Do not automatically replay a failed turn that already streamed a tool call. Non-Chat APIs, aborts, disabled retries, and content filters are not opted in. This is client-side recovery, not a guarantee that the upstream will stop failing.

After reinstalling dependencies, in the **current staging checkout only** (`piweb-ctl which`):

```sh
node patches/apply-pi-chat-finish-error.mjs
node --test lib/pi-chat-finish-error.integration.test.mjs
```

The patcher checks version, paths, link counts and SHA-256 for `pi-coding-agent` and both available `pi-ai` copies before writing; rerunning is safe. If the source changes, review instead of forcing the patch. Independent of the existing encrypted-content / premature-EOF patches. The web service imports the unbundled SDK; this does not patch a separately installed CLI. Use the normal staging validation and blue/green switch for deployment.

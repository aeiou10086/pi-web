# Issue: `remote` 工具的 exec 动作忽略 abort signal，导致宿主"停止"无法中断正在执行的远程命令

**Package**: `pi-ssh-remote@0.1.13`
**Repo**: https://github.com/petrichor20211/pi-ssh-remote

## 问题

`remote` 工具的 `exec` 动作在执行长命令时**无法被宿主的"停止/中止"打断**。用户点了停止，工具仍会继续跑，直到远程命令自己结束（或被内部的 `timeout` 杀掉）；宿主的 abort 请求会**一直挂起不返回**。

对比：**被路由的 `bash` 工具是可以被正确中断的**（会返回 `Command aborted`），说明这是 `remote` 工具这条路径特有的问题。

## 根因（两层）

**第 1 层**：工具回调把 abort signal 丢弃了。

```ts
// index.ts:1434
async execute(_id, params, _signal, _update, ctx) {
//                         ^^^^^^^ 从未使用
  ...
  const formatted = await withReconnect((client) => execRemoteLimited(
    client, `cd -- ... && ${params.remoteCommand}`, timeoutSeconds,
    limits.execMaxLines, limits.execMaxBytes,
    //                     ^^^ signal 没有传进来
  ));
```

```ts
// index.ts:778  execRemoteLimited 的签名里根本没有 signal
function execRemoteLimited(client, command, timeoutSeconds, maxLines, maxBytes) { ... }
```

**第 2 层（更隐蔽）**：只做 `stream.close()` 是不够的。
实测发现：signal 确实触发了、`stream.close()` 也执行了，但**长命令运行期间 channel 的 `"close"` 事件不会触发**，于是 promise 永远不 settle → 工具挂着 → 整个 run 挂着 → 宿主的 abort 请求也一直不返回。

（日志证据：abort 监听器打印了 "abort fired"，但 `close` 回调从未打印。）

## 复现

1. 连接一个 SSH 远程环境
2. 调 `remote` 工具：`{ action: "exec", remoteCommand: "sleep 900; echo DONE", timeout: 910 }`
3. 命令执行期间点宿主 UI 的 **Stop**
4. 观察：abort 请求挂起不返回，run 仍是"运行中"，直到命令自然结束

在 pi-web 上可观测到的现象：`GET /api/agent/running` 里该会话长时间仍在 `runningSessionIds` 中，`POST /api/agent/<id> {"type":"abort"}` 长时间无响应。

## 期望行为

`remote` exec 应当像 `bash` 一样响应 abort：**立即** settle 工具调用并终止远程命令。

## 建议修复

把 signal 传入 `execRemoteLimited`；abort 时**先立即 settle promise**，再强制销毁 channel（不要依赖 `"close"` 事件）。

```diff
 function execRemoteLimited(
   client: SshClient,
   command: string,
   timeoutSeconds: number,
   maxLines: number,
   maxBytes: number,
+  signal?: AbortSignal,
 ): Promise<ReturnType<RemoteExecAccumulator["finish"]>> {
   const resolvedTimeout = parseRemoteTimeout(timeoutSeconds);
   return new Promise((resolve, reject) => {
+    if (signal?.aborted) return reject(new Error("aborted"));
     client.exec(withRemoteTimeout(command, resolvedTimeout), (error, stream) => {
       ...
-      const cleanup = () => clearTimeout(timer);
+      const abort = () => {
+        // `close()` is only a graceful request: while a long remote command is
+        // running it may never surface as a "close" event, leaving the tool —
+        // and the whole run — hanging. Settle the promise right away, then force
+        // the channel down so the remote command dies too.
+        try { stream.close(); } catch { /* ignore */ }
+        try { (stream as { destroy?: () => void }).destroy?.(); } catch { /* ignore */ }
+        fail(new Error("aborted"));
+      };
+      signal?.addEventListener("abort", abort, { once: true });
+      const cleanup = () => {
+        clearTimeout(timer);
+        signal?.removeEventListener("abort", abort);
+      };
       ...
       stream.on("close", (code: number | null) => {
         if (settled) return;
         cleanup();
+        if (signal?.aborted) {
+          fail(new Error("aborted"));
+          return;
+        }
         ...
```

以及调用处：

```diff
-    async execute(_id, params, _signal, _update, ctx) {
+    async execute(_id, params, signal, _update, ctx) {
...
           limits.execMaxLines,
           limits.execMaxBytes,
+          signal,
         ));
```

注意：同文件 1712 行的 `/remote exec` **斜杠命令**路径也调用了 `execRemoteLimited`，如果命令处理器能拿到中止信号，建议一并传入。

## 验证（在 pi-web 上实测）

打上补丁后：

| 指标 | 修复前 | 修复后 |
|---|---|---|
| `POST /api/agent/<id> {"type":"abort"}` | 挂起 >180s 不返回 | **0 秒返回 HTTP 200** |
| 会话状态 | 一直 running，等命令自然结束 | **立即停止** |
| 工具结果 | 无（工具从未返回） | `ERR "aborted"` |

## 影响

所有依赖宿主 abort 来停止工具调用的集成（例如 pi-web 的 Stop 按钮）都会受影响。

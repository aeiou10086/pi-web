# Pi 0.87.1：Stop 后不再准备下一轮

`pi-agent-core/dist/agent-loop.js` 在工具批次结束时会写回工具结果并发送 `turn_end`。旧版即使此时已经收到 abort，仍可能取出排队消息、调用 `prepareNextTurn`（其中可能做自动压缩）并再次调用模型。

补丁保留本轮的工具结果、`finishTurn` 和 `turn_end`，但在进入下一轮或轮询后续消息前检查 abort，沿用正常的 `agent_end` 收尾。已经进入的下一轮准备结束时也检查 abort，不再发出下一次模型请求。补丁不强制跳过正在运行的工具或扩展的清理逻辑。

`rpc-manager.ts` 的 Stop 仍须等 SDK 收尾和队列重放准入。它现在返回 `historyActionsIdle`：只有 SDK 与 wrapper 确认没有运行、压缩、后续交接或其它写命令，且浏览器已收到终态事件时，前端才跳过重复的状态查询。慢于 1 秒的 Stop 会在服务端日志中分开记录 `sdk` 与 `replay` 时间，以及活跃工具与队列的数量，不记录命令、消息或输出。

安装依赖后，先用 `piweb-ctl which` 确认 staging，在该目录执行：

```sh
node patches/apply-pi-stop-turn-boundary.mjs
node --test lib/pi-stop-turn-boundary.test.mjs
```

脚本校验 Pi 版本、路径及哈希，预检并更新顶层和 SDK 内嵌的 `pi-agent-core`，可重复执行。联动测试使用本地模拟 provider 验证取消后保留工具结果、不再准备或请求下一轮，不使用真实模型。

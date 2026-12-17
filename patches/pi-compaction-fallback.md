# pi-coding-agent 0.87.1: probe deepseek-v4-flash before every compaction

## 需求

每次压缩（自动阈值/溢出恢复压缩、手动 `/compact`）之前，先发一条 `say hi` 探活 `glm-gateway/deepseek-v4-flash`：可用就用它做摘要，否则回退到会话当前模型。

## 实现

`dist/core/agent-session.js`：

- 模块级常量 `SUMMARIZATION_FALLBACK_MODEL`，默认 `{ provider: "glm-gateway", modelId: "deepseek-v4-flash" }`，可用环境变量 `PI_SUMMARIZATION_FALLBACK_MODEL`（形如 `provider/modelId`）覆盖；`SUMMARIZATION_PROBE_TIMEOUT_MS = 15000`。
- 新增 `_trySummarizationFallbackModel(signal)`：查模型 → 解析 auth → `_probeSummarizationFallback` 探活 → 成功则返回该模型的 `{model, apiKey, headers, env}`，任一步失败返回 null。
- 新增 `_probeSummarizationFallback(model, auth, signal)`：`completeSimple` 发 `say hi`（`maxTokens 512`、`maxRetries 0`、`cacheRetention none`、15s 超时+abort），仅当 `stopReason === "stop"` 且无错误时视为可用。
- `_getSummarizationRequestAuth(model, signal)` 开头先走 fallback；fallback 不可用再走原有会话模型逻辑。该方法是压缩和分支摘要共用的单一入口。

不回退到会话正在使用的同一个模型；无 auth、模型不存在、探活失败/超时/出错都安全回退到会话模型，不影响压缩本身。

## 重新应用（npm install 之后，顺序执行）

```sh
node patches/apply-pi-chat-finish-error.mjs   # 同一 agent-session.js 的前置补丁
node patches/apply-pi-compaction-fallback.mjs
node patches/apply-pi-compaction-reasoning.mjs  # 独立的 compaction.js
```

补丁前/后 sha256（`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js`）：

- before: cdf498767a8a88cb8028997572cd36087659ad39c77f11f1ace71c36685f644b
- after:  8ce47a111999146a10bd1269d9051edb8ff385ed385f51cc22949a6d2ba78a06

脚本校验版本、路径/硬链接数与哈希，幂等；前置补丁未打或原文件不匹配时拒绝覆盖。改的是 `serverExternalPackages` 的 pi 本体，staging 上 `piweb-ctl staging restart` 即可加载。

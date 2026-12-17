# pi-coding-agent 0.87.1: give compaction summaries room for reasoning

## 问题

推理模型（如 `gpt-6.2-astra`，`reasoning: true`，`thinkingLevel: high`）在会话上下文接近上限时，压缩（compaction）会静默失败：摘要请求的 `max_output_tokens` 只按 `reserveTokens` 的 80% 计算（默认 `13107`），没有像主循环那样把思考预算（high=16384）加进去。于是模型在思考阶段就撞上 `max_output_tokens`，返回 `length`，`compact()` 抛错，`_runAutoCompaction` 捕获后返回 false 且**不写 compaction 条目**。

后果是阈值压缩和「超长回复的 compact-and-retry」都失效，上下文一路涨到 99%，模型每次只能输出 16 个 token（`incomplete.max_output_tokens`），会话卡死并最终停止。

## 修复

`dist/core/compaction/compaction.js`：新增 `summarizationMaxTokens()`，为推理模型的摘要请求在摘要预算之上叠加思考预算（`minimal 1024 / low 2048 / medium 8192 / high 16384`，`xhigh`/`max` 按 high），再按 `model.maxTokens` 封顶。`generateSummaryWithUsage`（0.8 预算）和 `generateTurnPrefixSummary`（0.5 预算）都改用它。

非推理模型、`thinkingLevel === "off"` 或未设 thinking 的行为不变。

同时给摘要请求加了 `timeoutMs`（180s）和重试上限（最多 2 次重试）。摘要是一次性内部请求，不能继承会话的 `retry.maxRetries`（本环境是 100），否则模型持续瞬时失败时会把整个 run 挂在压缩里数小时。

## 重新应用（npm install 之后）

```sh
node patches/apply-pi-compaction-reasoning.mjs
```

补丁前/后 sha256（`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js`）：

- before: 871f81769ef67a78c63cfc674e09f13097899effe4677f156a3613878c387640
- after:  a4e86b91ce103f80715266e4a08878b5468ed326282210091fee3c27f6b6cb76

脚本校验版本（0.87.1）、路径/硬链接数与前后哈希，幂等；版本或原文件不匹配时拒绝覆盖。改的是 `serverExternalPackages` 的 pi 本体，staging 上 `piweb-ctl staging restart` 即可加载，无需 build。

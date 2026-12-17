# Pi 0.87.1：加密内容校验错误加入既有重试

网关返回 HTTP 400 且错误码为 `invalid_encrypted_content` 时，沿用既有自动重试机制。

## 修改范围

仅扩展 `pi-ai/dist/utils/retry.js` 中的共享错误分类器。当前安装同时存在顶层副本和 `pi-coding-agent/node_modules/@earendil-works/pi-ai` 内嵌副本，两处均应用相同补丁；真实 SDK 集成测试用于防止只改顶层却未生效。加入：

- 精确错误码 `invalid_encrypted_content`（单词边界，不匹配任意后缀）；
- `encrypted content for item … could not be verified`，以及省略 item 的精确诊断；
- `encrypted content could not be decrypted or parsed`。

`AgentSession` 及摘要调用已经共享此分类器。启用时沿用原有 `retry.enabled/maxRetries/baseDelayMs/maxAgentDelayMs`、回调事件、可取消退避和重试耗尽处理。

不修改：模型配置、认证、网关连接、用户重试设置、会话格式、历史用户消息或不透明的 thinkingSignature。普通 400、认证错误、额度/计费错误不因此重试。已有过载、限流、提前断流重试保持。

## 不能保证什么

错误表明上游不接受重放的加密内容；可能与网关上游切换等有关，但未用真实凭据验证根因。原样重试可能恢复，也可能继续失败。此补丁仅加入已有**有界**重试，不额外增加内层重试，不静默移除旧上下文。持续失败仍明确结束，不声称已经修复上游密文兼容性。

## 补丁与重新应用

`node_modules` 的改动会被安装覆盖。补丁：

- `patches/pi-ai-0.87.1-encrypted-content-retry.patch`
- `patches/apply-pi-encrypted-retry.mjs`

安装后在项目根目录执行：

```sh
node patches/apply-pi-encrypted-retry.mjs
```

脚本预检所有已安装副本的版本、前后镜像哈希及非共享文件路径；已应用时幂等退出，版本或原文件不匹配时拒绝覆盖。若安装后已去重则只处理实际存在的副本。未自动修改 npm 安装流程。

## 验证

```sh
node --test --test-timeout=60000 lib/pi-encrypted-retry.test.mjs lib/pi-encrypted-retry.integration.test.mjs
```

单元测试在修改前 4 项失败、修改后 8/8 通过，覆盖精确错误识别、恢复一次、耗尽、禁用、Stop 取消、退避上限及原有分类回归。加上真实 SDK + 本机 Responses SSE 的 9 项集成测试，**17/17 通过**；检查重试事件顺序、用户 prompt 不丢不重复、失败原始记录保留及 context_edit 恢复省略。绝不调用付费模型或读取真实凭据。

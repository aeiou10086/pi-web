# Pi 0.87.1：重放加密推理内容被网关拒绝时，去密文重试一次

## 现象

使用 `api: openai-responses` 的会话在工具调用之后偶发整轮失败：

```
API error (400): {"code":"invalid_encrypted_content",
 "message":"The encrypted content for item rs_example could not be verified.
 Reason: Encrypted content could not be decrypted or parsed."}
```

同一会话里重试有时成功、有时继续失败，最终可能连着报错几十秒。

## 可能原因

- pi 用 Responses API 的**无状态**模式（`store: false`），为了跨轮保留推理上下文，请求里带
  `include: ["reasoning.encrypted_content"]`，并把上一轮返回的 reasoning item（含
  `encrypted_content`）原样重放进 `input`。
- 在多通道网关中，密文可能只能由生成它的上游通道解密。若下一次请求或重试被分配到其他通道，
  重放密文就可能触发 `invalid_encrypted_content`。

## 修复

`dist/api/openai-responses.js`：

1. 首次请求失败且错误属于上述密文类错误时，**把 `params.input` 里 reasoning item 的
   `encrypted_content` 去掉**（保留 item 本身、`id`、`summary`，因此 `function_call` 的配对校验不变），
   然后**再发一次**请求；成功即正常返回，不再往上抛 400。
2. 其它错误（普通 400、认证、额度）不受影响，仍然直接失败。
3. 已有的一层（`utils/retry.js` 把 `invalid_encrypted_content` 归入可重试）保留：极端情况下
   去密文重试仍失败时，仍走原来的有界重试/放弃逻辑。

代价：被去掉密文的那几轮，模型拿不到上一轮完整的加密推理链，但 summary 文本仍在；相对
“整轮 400 / 长时间重试”是明显更优的降级。

## 补丁与重新应用

`node_modules` 的改动会被安装覆盖。补丁：

- `patches/apply-pi-encrypted-content-strip.mjs`

安装后在项目根目录执行：

```sh
node patches/apply-pi-encrypted-content-strip.mjs
```

脚本会校验所有已安装副本（顶层 `pi-ai` 与 `pi-coding-agent` 内嵌副本）的版本、路径/硬链接数、
打补丁前后 sha256，幂等；版本或原文件不匹配时拒绝覆盖。

打补丁前后 sha256（`dist/api/openai-responses.js`）：

- before: `3e95145f94ac2a255d1adc0ae65cf02c2e6d479f7a2dbf5c466db21885c29ec6`
- after:  `5bf112ae72ba0df84b269fa6e27a5a3f1aad6643120b23e38cfa5db5936db3fe`

## 验证

```sh
node --test lib/pi-encrypted-content-strip.integration.test.mjs
```

测试用本机 loopback 起一个真实 Responses SSE fixture：第一个请求返回
`invalid_encrypted_content`，第二个请求断言 `input` 里的 reasoning item **仍在**（`id`、`summary` 保留）
但 `encrypted_content` 已去掉，并返回正常 SSE。修复前该测试失败（8s 内直接报错），修复后通过。
全程不调用真实模型、不使用真实凭据。

## 与既有补丁的关系（为什么不会互相打架）

相关 `node_modules` 补丁及其作用范围：

| 补丁 | 目标文件 | 所在层 | 作用 |
|---|---|---|---|
| `apply-pi-encrypted-retry.mjs` | `dist/utils/retry.js` | 错误分类 | 把 `invalid_encrypted_content` 判为可重试 |
| `apply-pi-retry-stream-ended.mjs` | `dist/utils/retry.js` | 错误分类 | `stream ended before …` 判为可重试 |
| `apply-pi-encrypted-content-strip.mjs` | `dist/api/openai-responses.js` | 请求负载 | 去密文后在同一请求内重发一次 |
| `apply-pi-compaction-reasoning.mjs` | `dist/core/compaction/compaction.js` | 摘要请求 | reasoning 预算 + 摘要重试上限 |

- 前两个补丁和本补丁**没有文件重叠**，执行顺序无所谓。
- 语义上是嵌套的两层：本补丁在**请求层**先自愈；自愈失败（或错误不属于密文类）才抛给**轮次层**的
  有界重试。内层成功时外层根本不会触发，所以不会出现「重试次数翻倍」。
- 锚定保护：本补丁的 apply 脚本只接受 `openai-responses.js` 的原始哈希 `3e95…` 或本补丁结果
  `5bf1…`。将来若有别的补丁先改了这个文件，脚本会报错拒绝覆盖，而不是把两层静默叠加。
- 回归：`node --test lib/pi-encrypted-retry.test.mjs lib/pi-encrypted-retry.integration.test.mjs
  lib/pi-encrypted-content-strip.integration.test.mjs` → 18/18 全过（含原有的轮次级重试集成测试）。
- 本补丁作用于 `openai-responses` 共享传输层，不针对单个模型。

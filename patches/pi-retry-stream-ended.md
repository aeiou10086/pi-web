# pi-ai retry: "stream ended before the terminal event"

pi-ai 0.87.1 的重试白名单里只有 `stream ended before message_stop` 和
`stream ended before a terminal response event`，没覆盖 glm-gateway 的措辞
`Upstream stream ended before the terminal event`。该错误被判定为非瞬时错误，
run 直接以 `stopReason=error` 停下，会话不再自动重试。

把这三类统一成一个更宽的模式 `stream ended before`（仍然是"上游流提前结束"
这一语义），任何上游流提前断掉的响应都会被当作瞬时错误走既有的有界退避重试。

复现：会话 01a17222 收到
`{"error":{"message":"Upstream stream ended before the terminal event (...)"}}`
后停止。

## 应用顺序（npm install 之后）

1. `node patches/apply-pi-encrypted-retry.mjs`
2. `node patches/apply-pi-retry-stream-ended.mjs`
3. `piweb-ctl staging restart`（改的是 node_modules/@earendil-works/*，无需 build）

两处安装副本都要打：
- `node_modules/@earendil-works/pi-ai`
- `node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai`

补丁前后 sha256：
- before: 8518b22c663ce3cbea9bc8c016e5b912dc9818fb18118512fa8aca3ebd539715
- after:  7eced0e6a1c1be5f7114381233916985ad68ff70557fcf4a4b7c3c199c824aa5

# Pi 任务完成通知（macOS）

任务正常结束且无待处理消息时，通知显示 **Pi Web · YUE-SWARM** 或 **Pi · YUE-SWARM**，正文为“任务已完成”。Web 通知优先使用当前会话名；未命名时使用与侧栏同源的首条用户消息显示标题（技能和会话引用采用侧栏的摘要，不暴露展开内容），没有有效名称和文字时才取会话 ID 前 8 位，再缺失则只显示应用名。通知标题最多 48 个 Unicode 码点，清理控制字符。Web 在最终闲置时确定标题，而不是在 SDK 结算时缓存；不从模型回复推断名称，不请求 API。终端版和旧宿主仍仅使用会话名或短 ID。**会话名、未命名会话的首条消息标题或短 ID 可能显示在锁屏上。**

## Web（Pi SDK 0.87.1 RPC / 1.10.0 蓝绿实例）

SDK 1.10.0 的 Web 扩展运行在 TUI 模式，只接受 `PIWEB_ROLE=prod` 或 `staging` 且 `input.source=rpc` 的任务。旧版 0.87.1 RPC 保留原有结算兼容，不放宽错误判定。

**重试与完成契约（1.10.0）**

- `agent_end` 只结束一次底层循环。`auto_retry_*` 和 `agent_end.willRetry` 属于会话订阅事件，扩展收不到。扩展不解析错误文字，也不自行重试。
- 例如 429 后，只有 `message_end`、`turn_end`、`agent_end` 一致指向无内容的 assistant 错误，且该轮没有流式更新、输出用量或工具结果，才暂不判死。下一次 `agent_start` 后，首个 `turn_end.context.contextEntries` 必须能按上次 `messageEntryId` 找到原消息条目，且其投影 `messages` 为空。缺条目不等于已省略。连续重试逐次核对；此前已成功的工具轮不算失败轮的局部输出。
- 在本版宿主中，插件通过会话独立的事件总线探测 `pi-web/v1/task-idle-probe`，只在收到同一会话的 `pi-web/v1/task-idle` 后才同步消费一次已核实的结算，重复或错误 `sessionId` 不会发送额外通知。宿主不执行原生通知；插件未加载、纯聊天、子会话、侧聊天和手动停止均不从宿主发送。旧版无此事件的宿主仍按 SDK 结算，不能据此判断后台子任务是否结束。
- 宿主闲置事件携带 `{ sessionId, sessionName, displayTitle }`：`displayTitle` 是从当前会话名或首条用户消息生成的有界侧栏标题，最多 50 个 Unicode 码点；插件优先使用这个自有字段，再做通知标题的 48 码点清理截断，不读会话历史。自有空值表示没有有效标题，直接回退短 ID，不复用旧名。旧宿主只有自有 `sessionName` 时仍使用权威实时名称；只有 `sessionId` 时在最终闲置重新按 `pi.getSessionName()` → `ctx.sessionManager.getSessionName()` 读取，失败或未命名才用短 ID。正文保持不变。
- 父会话先结算而后台子任务未结束时，仅暂存会话 ID 和上下文 `ctx`，不缓存标题，因此等待后台任务或最后汇总期间改名仍使用最终名称。后续无新输入的运行必须收到状态为 `completed` 的 `pi-web:subagent-notification` 自定义消息才继承资格。子报告失败、取消或状态不明均不通知。只有最后一次汇总真正结束后才通知；显式停止（包含等待子任务时的 `pi-web/v1/task-stop`）、换会话、重载、关闭时不补发。运行时销毁后不扫描历史补报。
- 按已投递的 RPC `steer` 和 `followUp` 逐条核销，并核对 `agent_end` 的用户消息数，不保存或比较正文。重叠普通输入、撤回后未投递或来源不明的追加消息均跳过。SDK 没有逐条关联 ID，计数不能证明消息内容相同。
- 每轮单独核对工具调用 ID，允许跨轮复用。中间的工具错误只可由后续完整、全部成功的工具批次解除；同批其他工具成功、只输出文字、缺少工具结果均不能覆盖工具失败。最终 assistant 必须以 `stop` 结束且有非空文本、`agent_before_settle` 为 `completed` 且不继续、无待处理消息、`agent_settled.aborted=false` 且会话空闲。最终失败、取消、截断或未证明已恢复的模型错误不会通知。

在 Pi Web 的「插件管理」选择全局范围，输入本机 `integrations/pi-mac-notify/web/` 目录的实际绝对路径，安装并启用。保留 `package.json` 和 `notify.js`，不要再单独加载脚本。停用或移除也在该界面操作；变更后重新加载会话。全局包也会影响共享配置的其他 RPC 客户端，纯聊天模式不加载扩展。

## 终端（Pi CLI 0.84.2，交互式 TUI）

从仓库根目录运行，或单独复制 `.ts` 文件并替换路径：

```sh
pi --no-extensions -e "./integrations/pi-mac-notify/terminal/pi-terminal-notify-0842-r2.ts"
```

`/task-notify-status` 查看计数，`/task-notify-off` 停用当前实例。不要全局注册终端版或双重加载。其他版本未验证。

通知仅提交到运行 Pi 的 Mac，不是浏览器推送。取消、出错或状态不明时可能跳过；完成后按键不能撤回通知。实际显示取决于系统权限和专注模式。

离线回归（仓库根目录，Node 22.23，模拟发送，不触发系统通知）：

```sh
node --experimental-strip-types --test integrations/pi-mac-notify/notify.test.mjs
```

### 固定安装路径（可选）

蓝绿切换会交换源码目录的角色。为避免插件随目录指向旧版本，建议从已审发布版本复制到稳定位置，Web 只登记一次该位置，不能同时登记仓库路径。以下命令适合首次安装；升级前核对原有文件并备份。启动器依赖 PATH 中的 npm 版 `pi` 和 Node，核对已安装版本和扩展摘要；修改终端脚本时要同步更新启动器中的 SHA-256。

```sh
cd integrations/pi-mac-notify
root="$HOME/.local/share/pi-mac-notify"
mkdir -p "$root/web" "$root/terminal" "$HOME/.local/bin"
install -m 600 web/notify.js web/package.json "$root/web/"
install -m 600 terminal/pi-terminal-notify-0842-r2.ts "$root/terminal/"
install -m 700 pi-notify "$HOME/.local/bin/pi-notify"
# 在 Web 插件管理的 Source 中填入以下命令打印的路径：
printf '%s\n' "$root/web"
```

启动终端用 `~/.local/bin/pi-notify`。此命令不会同时加载其他扩展。Web 版对排队与追加指令的区分受 SDK 限制，叠加任务可能漏报。

# 本机蓝绿切换：恢复被部署打断的运行

本机控制器 `~/.piweb/piweb-ctl.sh` 在通过 staging 检查并即将停止旧 prod 时执行：

```sh
resume_snapshot=$(PIWEB_RESUME_EXCLUDE="$resume_exclude" python3 "$HOME/.piweb/piweb-resume-after-switch.py" snapshot "$PORT" "$PW_FILE") || resume_snapshot='[]'
```

切换成功、`do_start` 验证新 prod 后，用新的 prod 角色端口和密码执行：

```sh
printf '%s\n' "$resume_snapshot" | PIWEB_RESUME_EXCLUDE="$resume_exclude" python3 "$HOME/.piweb/piweb-resume-after-switch.py" resume "$PORT" "$PW_FILE"
```

这两步必须在同一次 `switch --detach` 的脱离进程中执行。`rollback`（包括自动回滚）不发续跑消息。默认也检查发起切换的会话，不因 `PI_SESSION_ID` 自动排除。仅本次切换可用 `switch --detach --no-resume` 禁用，或用 `--resume-exclude ID[,ID...]` 显式排除指定会话；这两个选项不会进入服务进程的环境。

```sh
install -m 700 ops/piweb-resume-after-switch.py "$HOME/.piweb/piweb-resume-after-switch.py"
python3 -B ops/piweb-resume-after-switch.test.py
```

助手只通过鉴权后的本机 API 工作。新构建提供 `/api/agent/running?forSwitch=1` 来筛选正常运行、已持久化且没有等待弹窗／停止／重试／排队的主会话。首次切换的旧构建没有该字段，助手会保守地用运行状态和短暂的 SSE 快照筛选；未确认的会话不续跑。没有新端能力的构建不会收到补发。

恢复时，服务端在正常 prompt 准入门内确认目标会话尚空闲，且最后一个未完成用户回合仍匹配停止前的记录。助手只对每个命中会话发一次「继续」，超时或状态不明不盲重试。续跑不是恢复进程或重放旧工具调用；当前命令仍会被部署打断，模型从落盘历史继续。日志只记录计数，不记录会话内容和凭据。

启用 [GitHub 发布队列](github-sync.md) 后，切换控制器会在上述恢复检查结束后同步上线快照；无需会话手动推送。

## Stop、消息插入与连接回收

- 端口不再监听不等于原实例已退出。`piweb-ctl` 只对控制器记录的单个 Next 进程操作。TERM 后按原 PID 等待退出；20 秒仍未退出时，再核实进程身份及端口归属才可定向 KILL。身份不符或端口被他人接管时停止操作，禁止盲杀或按进程组清理。旧控制器的无身份记录不自动采信；首次升级时对已运行实例独立核验后追加 `adopt <角色> :<端口> pid=<PID> src=<工作树> id=<next_identity 输出>`（沿用控制器时间戳）。保留 `history.log`，核对角色、启动记录、PID、工作树、启动时间和监听者后再处理异常。
- 聊天、终端、文件监视三类常驻 SSE 在 HTTP/1.1 下合计最多使用 4 个名额：两个共享、聊天和侧栏各有一个前台名额。通过同源 Web Locks 协调标签页；不支持时只允许聚焦页面使用。已确认使用 HTTP/2 或 HTTP/3 时不施加此限制。预算并不限制登录流程、下载、旧标签页或其他应用的流量。**上线后要刷新所有旧 Pi Web 标签页**，旧版脚本不会自动参与协调。
- 不可见的终端面板释放输出连接，挂载期间通过短请求续租原 PTY 或保留已退出终端的末尾输出。恢复时从已有 offset 继续，不重发输入。原有的 128 KiB 级滚动缓冲和两分钟失联过期机制仍适用；浏览器长期冻结也可能导致续租中断。
- 原请求尚未发出时，Stop 在本地取消并恢复草稿；等待确认期间的插入按序发送。已发请求遇到不确定结果时不自动重发。Stop 未确认会提示用户，超时不会让旧的 Stop 留在浏览器队列里继续等。收到超时提示不等于服务端已停止，请先检查该回合状态。
- 回归：`python3 -B ops/piweb-retire.test.py`；`node --experimental-strip-types --test hooks/prompt-admission.test.mjs lib/terminal-manager.test.mjs`；`node e2e/control-liveness.mjs`（Playwright 自带的 Chromium Headless Shell、模拟前台焦点、随机回环端口、无真实模型）。macOS 上这些回归不用系统 Edge，临时配置仍可能触发账号钥匙串弹窗。用临时 HOME 时需显式传入已安装的 `PLAYWRIGHT_BROWSERS_PATH`；缺少对应版本时停止，不回退到系统浏览器。

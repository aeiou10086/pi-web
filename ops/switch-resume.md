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

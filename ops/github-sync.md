# 热切换后同步 GitHub

仅用于已有 `piweb-ctl` 蓝绿环境，默认关闭。开通前确认 fork 的可见性、许可证、提交身份及**待发布的整个源码树**。只发布已提交源码，不自动 `git add`，不会扫描或复制机器上的配置、密码、日志或未跟踪的插件。已跟踪文件仍会公开，提交前务必审阅。macOS 通知插件以 [仓库版本](../integrations/pi-mac-notify/README.md) 为准，不要只改安装目录。

## 一次性设置

先配置 HTTPS `fork` 指向自己的 GitHub 仓库，确认 `main` 已存在且允许普通推送。账号凭据交给系统 Git 凭据助手。以下在**已审核的 staging** 源码目录中运行：

```sh
install -m 700 ops/piweb-ctl.sh ops/piweb-github.py ops/piweb-resume-after-switch.py "$HOME/.piweb/"
git ls-remote fork refs/heads/main
python3 -B ops/piweb-github.py setup "$PWD" OWNER/REPO 已确认的40位远端提交号
piweb-ctl github status
```

`setup` 将源仓库和指定 fork 绑定到独立的 `~/.piweb/github.git` 裸库，不在源码仓库换分支或更新远端。蓝绿目录要属于同一个 Git 仓库。切换时实际执行的是 `~/.piweb/` 里的脚本，改控制器需测试后显式更新。其他机器不必启用同步。

## 发布与恢复

1. `piweb-ctl which`；只在 staging 修改，审查并提交预期文件，保持工作树干净。`piweb-ctl staging build` 将提交与 BUILD_ID 绑定。旧构建、工作树不干净或构建后更改提交，均在停服前拒绝切换。依赖目录补丁先落成仓库文件，重新构建。
2. `piweb-ctl staging test`，检查日志、冒烟。通过后 `piweb-ctl switch --detach`。新 prod 健康后先按[既有规则](switch-resume.md)尝试自动发送「继续」，再自动发布刚才固定的版本；不等模型跑完，不会重发提示。`--no-resume` 只关闭续跑。回滚、失败的切换、单独 build/restart 都不推送。
3. 每次新源码树生成一个公开快照提交，父提交是上一公开版本，Git tree 等于部署提交的 tree；相同 tree 去重。私有中间历史、提交说明不推送。不要用本地 main 或蓝绿分支直接 push 覆盖公开快照链。首次设置时的远端历史原样保留。
4. `piweb-ctl github status` 显示本地队列和最后一次远端核验结果，不联网。网络失败不回滚已上线服务；有限重试后保留队列，下次成功切换会补齐。也可用 `piweb-ctl github retry`，不必重新切换或重发「继续」。若远端被独立修改，先人工核对差异，不强推。不要删除队列。`piweb-ctl history` 和 `~/.piweb/logs/detach.log` 记录结果。

离线回归：`python3 -B ops/piweb-github.test.py`，使用临时 Git 仓库及模拟进程控制，不接触运行实例。

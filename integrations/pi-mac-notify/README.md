# Pi 任务完成通知（macOS）

任务正常结束且无待处理消息时，通知显示 **Pi Web · YUE-SWARM** 或 **Pi · YUE-SWARM**，正文为“任务已完成”。完成时读取当前会话名（最多 48 个 Unicode 码点，清理控制字符），未命名则取会话 ID 前 8 位，再缺失则只显示应用名。不从提示或回复推断。**会话名或短 ID 可能显示在锁屏上。**

## Web（Pi SDK 0.87.1 RPC / 1.10.0 蓝绿实例）

新版 Web 以 TUI 模式运行扩展；只对 PIWEB_ROLE=prod 或 staging 且输入来源为 RPC 的任务生效。必须收到明确未取消的结束事件。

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

#!/usr/bin/env bash
# piweb-ctl —— pi-web 蓝绿控制器
#
#   角色（端口 / 数据目录 / 密码 / 允许主机）固定，目录（代码版本）可换。
#   切换 = 让 prod 角色指向另一个目录并重启，build 永远只在 staging 发生。
#
#   ~/.piweb/
#     roles/<role>.env   PORT BIND AGENT_DIR ALLOWED_HOSTS
#     <role>.src         该角色当前使用的源码目录（切换时交换）
#     <role>.pw          该角色的浏览器密码
#     logs/<role>.log    运行日志；logs/build-<role>.log 构建日志
#     history.log        所有 start/stop/build/switch 记录
#
# 用法:
#   piweb-ctl.sh status                      两个角色一览
#   piweb-ctl.sh which                       谁指向哪个目录
#   piweb-ctl.sh <role> start|stop|restart|status|log|test
#   piweb-ctl.sh staging test --save-baseline    把当前失败集存为基线；之后 test 只报新增失败
#   piweb-ctl.sh staging build               stop → next build → start（只允许 staging）
#   piweb-ctl.sh sync-data                   prod 数据 → staging（staging 必须已停）
#   piweb-ctl.sh switch                      staging 健康 → 交换目录 → 重启 prod → 续跑原先活跃的会话
#     switch [--no-resume] [--resume-exclude ID[,ID...]]  可手动禁用或排除指定会话
#   piweb-ctl.sh rollback                    交换回去 → 重启 prod
#   piweb-ctl.sh github status|retry            查看发布队列 / 重推已上线快照
#   piweb-ctl.sh history [N]
#
# 安全阀:
#   · 对 prod 直接 stop/restart/build 需要 PIWEB_PROD_OK=1（switch/rollback 不需要）
#   · 任何会杀掉某端口的操作，如果调用方自己就跑在那个端口的进程里，会拒绝；
#     加 --detach 则脱离父进程后台执行（会话会断，之后重新打开）
#   · build 永远只允许 staging
set -euo pipefail

PIWEB_HOME="${PIWEB_HOME:-$HOME/.piweb}"
ORIG_ARGS=("$@")
DETACH=0

# ---------------------------------------------------------------- utils
die()  { echo "[piweb] ✗ $*" >&2; exit 1; }
info() { echo "[piweb] $*"; }
now()  { date '+%Y-%m-%d %H:%M:%S'; }
hist() { echo "$(now)  $*" >> "$PIWEB_HOME/history.log"; }

github_sync() {
  PIWEB_HOME="$PIWEB_HOME" python3 -B "$PIWEB_HOME/piweb-github.py" "$@"
}

github_enabled() { [ -d "$PIWEB_HOME/github.git" ]; }

ensure_node() {
  command -v node >/dev/null 2>&1 && return
  local b
  b=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | tail -1 || true)
  [ -n "$b" ] && export PATH="$b:$PATH"
  command -v node >/dev/null 2>&1 || die "找不到 node"
}

listener_pid() { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true; }

http_code() {
  local c
  c=$(curl --noproxy '*' -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/" 2>/dev/null) || c=000
  echo "${c:-000}"
}

# 调用方（本脚本及其祖先）是否跑在 PID $1 里面
inside_pid() {
  local target="$1" p=$$
  while [ -n "$p" ] && [ "$p" != "0" ] && [ "$p" != "1" ]; do
    [ "$p" = "$target" ] && return 0
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
  return 1
}

# 若要杀的进程是自己的祖先：拒绝，或按 --detach 甩到后台
self_guard() {
  local port="$1" pid="${2:-}"
  if [ -z "$pid" ]; then pid=$(listener_pid "$port"); fi
  [ -z "$pid" ] && return 0
  inside_pid "$pid" || return 0
  if [ "$DETACH" = "1" ]; then
    local args=()
    for a in "${ORIG_ARGS[@]}"; do [ "$a" = "--detach" ] || args+=("$a"); done
    info "调用方运行在端口 $port 的实例内，脱离后台执行: ${args[*]}"
    info "日志: $PIWEB_HOME/logs/detach.log   （当前会话会断，之后重新打开即可）"
    # perl setsid：新会话+新进程组，父进程（pi-web 的 bash 工具/next-server）被杀或清理进程组都波及不到
    nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die "exec: $!"' -- \
        "$0" "${args[@]}" >> "$PIWEB_HOME/logs/detach.log" 2>&1 < /dev/null &
    disown
    exit 0
  fi
  die "调用方运行在端口 $port 的实例（pid ${pid}）内，执行会把自己杀掉。要么换到另一实例/终端执行，要么加 --detach"
}

# ---------------------------------------------------------------- role
load_role() {
  ROLE="$1"
  case "$ROLE" in prod|staging) ;; *) die "未知角色: ${ROLE}（prod|staging）";; esac
  local envf="$PIWEB_HOME/roles/$ROLE.env"
  [ -f "$envf" ] || die "缺 $envf"
  PORT=""; BIND=""; AGENT_DIR=""; ALLOWED_HOSTS=""
  # shellcheck disable=SC1090
  . "$envf"
  AGENT_DIR=$(eval echo "$AGENT_DIR")
  [ -n "$PORT" ] && [ -n "$AGENT_DIR" ] || die "$envf 缺 PORT/AGENT_DIR"
  BIND="${BIND:-0.0.0.0}"
  SRC=$(cat "$PIWEB_HOME/$ROLE.src" 2>/dev/null | tr -d '[:space:]')
  [ -n "$SRC" ] || die "缺 $PIWEB_HOME/$ROLE.src"
  PW_FILE="$PIWEB_HOME/$ROLE.pw"
  LOG="$PIWEB_HOME/logs/$ROLE.log"
  BUILD_LOG="$PIWEB_HOME/logs/build-$ROLE.log"
}

other_role() { [ "$1" = "prod" ] && echo staging || echo prod; }

sanity_src() {
  local p s
  p=$(cat "$PIWEB_HOME/prod.src" | tr -d '[:space:]')
  s=$(cat "$PIWEB_HOME/staging.src" | tr -d '[:space:]')
  [ "$p" != "$s" ] || die "prod.src 与 staging.src 指向同一目录: $p"
  [ -d "$p" ] || die "prod.src 不存在: $p"
  [ -d "$s" ] || die "staging.src 不存在: $s"
}

prod_ok() {
  [ "$ROLE" = "prod" ] || return 0
  [ "${PIWEB_PROD_OK:-0}" = "1" ] || die "对 prod 直接 $1 需要 PIWEB_PROD_OK=1（想换版本请用 switch/rollback）"
}

# ---------------------------------------------------------------- actions
# 停止时不能像状态查询那样只取首行。lsof 无匹配为 1 + 空输出；
# 多个监听者、诊断信息或非法 PID 一律拒绝，不允许向进程组发信号。
retire_listener() {
  local out rc=0
  out=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>&1) || rc=$?
  if [ "$rc" = 1 ] && [ -z "$out" ]; then return 0; fi
  [[ "$rc" = 0 && "$out" =~ ^[1-9][0-9]{0,8}$ && "$out" != 1 ]] || return 1
  printf '%s\n' "$out"
}

# 在 TERM 前固定身份，两次发信号前都重新核对。只接受 Next 设置的完整
# 进程标题，不能仅凭 node、cwd 或命令参数中出现 next-server 判断。
next_identity() {
  local pid="$1" cwd row uid dow month day clock year title fields=uid=,lstart=
  local next_title='^next-server( \(v[0-9][0-9A-Za-z.+_-]*\))?$'
  # 刚 fork 时还没有 Next 标题，先钉住 $! 的 owner 和出生时间，不读取 env 的参数。
  if [ "${2:-}" != birth ]; then
    cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p') || return 1
    [ -n "$cwd" ] && [ "$cwd" -ef "$SRC" ] || return 1
    fields=$fields,command=
  fi
  row=$(LC_ALL=C ps -ww -p "$pid" -o "$fields" 2>/dev/null) || return 1
  read -r uid dow month day clock year title <<< "$row" || return 1
  [[ "$uid" = "$EUID" && "$year" =~ ^[0-9]{4}$ ]] || return 1
  local birth="$uid $dow $month $day $clock $year"
  if [ "${2:-}" = birth ]; then printf '%s\n' "$birth"; return 0; fi
  [[ "$title" =~ $next_title ]] || return 1
  printf '%s|%s|%s\n' "$birth" "$cwd" "$title"
}

# 非子进程不能 wait；僵尸已退出，不再持有连接。查询失败不等于退出。
pid_exited() {
  local state rc=0
  state=$(LC_ALL=C ps -p "$1" -o stat= 2>&1) || rc=$?
  if [ "$rc" = 1 ] && [ -z "$state" ] && ! kill -0 "$1" 2>/dev/null; then return 0; fi
  [ "$rc" = 0 ] && [ -n "$state" ] || die "无法确认 pid $1 是否退出"
  [[ "$state" =~ ^[[:space:]]*Z ]]
}

wait_exit() {
  local i
  for ((i=0; i<$2; i++)); do
    pid_exited "$1" && return 0
    sleep 1 || die "等待 pid $1 退出失败"
  done
  pid_exited "$1"
}

# history 兼作每个角色的所有权日志；只认最后一条生命周期记录，不回搜旧 PID。
# 不推断无身份字段的遗留记录；升级时先人工核实旧实例，并追加一次 adopt。
managed_target() {
  local log="$PIWEB_HOME/history.log" line date time event role port pid rest id birth
  [ -e "$log" ] || return 0
  line=$(awk -v r="$ROLE" '$4==r && $3~/^(launch|start|retire|stop|adopt)$/ {last=$0} END {print last}' "$log") || return 1
  [ -n "$line" ] || return 0
  read -r date time event role port pid rest <<< "$line" || return 1
  [ "$event" != stop ] || return 0
  [[ "$pid" =~ ^pid=[1-9][0-9]{0,8}$ && "$pid" != pid=1 ]] || return 1
  pid=${pid#pid=}
  pid_exited "$pid" && return 0
  [ "$port" = ":$PORT" ] || return 1
  id=$(next_identity "$pid") || return 1
  birth=${id%%|*}
  case "$event:$rest" in
    "launch:src=$SRC id=$birth"|"retire:src=$SRC id=$id"|"adopt:src=$SRC id=$id"|"start:build="*" http="*" src=$SRC id=$id") ;;
    *) return 1 ;;
  esac
  printf '%s %s\n' "$pid" "$id"
}

require_idle() {
  local target listener
  target=$(managed_target) && listener=$(retire_listener) || die "$ROLE(:$PORT) 无法确认已停止"
  [ -z "$target$listener" ] || die "$ROLE(:$PORT) 仍有进程或监听者，请先完成停止"
}

signal_next() {
  local pid="$1" original="$2" sig="$3" listener current
  listener=$(retire_listener) || die "$ROLE(:$PORT) 无法确认唯一监听者，拒绝 SIG$sig"
  [ -z "$listener" ] || [ "$listener" = "$pid" ] || die "$ROLE(:$PORT) 已被 pid $listener 接管，拒绝 SIG$sig"
  if ! current=$(next_identity "$pid"); then
    pid_exited "$pid" && return 0
    die "$ROLE(:$PORT) 无法确认 pid $pid 身份，拒绝 SIG$sig"
  fi
  [ "$current" = "$original" ] || die "$ROLE(:$PORT) pid $pid 身份已改变，拒绝 SIG$sig"
  kill -"$sig" "$pid" || pid_exited "$pid" || die "向 pid $pid 发送 SIG$sig 失败"
}

do_stop() {
  local pid original listener target
  target=$(managed_target) || die "$ROLE(:$PORT) 无法验证控制器记录与进程身份，拒绝停止"
  pid=${target%% *}; original=${target#* }
  listener=$(retire_listener) || die "$ROLE(:$PORT) 无法确认唯一监听者，停止失败"
  [ -z "$listener" ] || [ "$listener" = "$pid" ] || die "$ROLE(:$PORT) 监听者 pid $listener 不属于本实例"
  if [ -z "$pid" ]; then
    [ "$#" = 0 ] || pid_exited "$1" || die "本次启动的 pid $1 尚未退出"
    info "$ROLE(:$PORT) 未运行"; return 0
  fi
  if [ "$#" -gt 0 ]; then
    [ "$pid" = "$1" ] && [ "${original%%|*}" = "$2" ] || die "不是本次启动的实例，拒绝清理"
  fi
  self_guard "$PORT" "$pid"
  # 必须先持久化，TERM 后即使控制器中断、端口已空，下次仍能核对原 PID。
  hist "retire $ROLE :$PORT pid=$pid src=$SRC id=$original" || die "无法记录待退役实例"
  info "$ROLE(:$PORT) 停止 pid $pid"
  signal_next "$pid" "$original" TERM
  # Next 收到 TERM 就可能关闭监听，但仍在处理长连接。不能以端口空闲代替退出。
  if ! wait_exit "$pid" 20; then
    info "$ROLE(:$PORT) pid $pid 20s 未退出，核对身份后尝试 SIGKILL"
    signal_next "$pid" "$original" KILL
    wait_exit "$pid" 5 || die "$ROLE(:$PORT) pid $pid 在 SIGKILL 后仍未退出"
  fi
  listener=$(retire_listener) || die "$ROLE(:$PORT) 无法确认端口已释放"
  [ -z "$listener" ] || die "$ROLE(:$PORT) 仍由 pid $listener 监听，停止失败"
  hist "stop  $ROLE :$PORT pid=$pid src=$SRC" || die "无法记录停止结果"
}

start_ready() {
  local pid="$1" birth="$2" build="$3" i listener id code
  for ((i=0; i<40; i++)); do
    listener=$(retire_listener) || return 1
    [ -z "$listener" ] || break
    pid_exited "$pid" && return 1
    sleep 1 || return 1
  done
  [ "$listener" = "$pid" ] || return 1
  sleep 2 || return 1
  id=$(next_identity "$pid") && [ "${id%%|*}" = "$birth" ] || return 1
  [ "$(retire_listener)" = "$pid" ] || return 1
  code=$(http_code "$PORT") || return 1
  [ "$(retire_listener)" = "$pid" ] && [ "$(next_identity "$pid")" = "$id" ] || return 1
  case "$code" in 200|30*) ;; *) info "$ROLE(:$PORT) http=$code"; return 1 ;; esac
  hist "start $ROLE :$PORT pid=$pid build=$build http=$code src=$SRC id=$id" || return 1
  info "$ROLE(:$PORT) 就绪 pid=$pid http=$code"
}

do_start() {
  ensure_node
  require_idle
  local pid birth build
  if [ ! -x "$SRC/node_modules/.bin/next" ] || [ ! -f "$PW_FILE" ] || [ ! -d "$AGENT_DIR" ]; then
    info "$ROLE 缺 next、密码文件或数据目录，无法启动"; return 1
  fi
  build=$(cat "$SRC/.next/BUILD_ID") || return 1
  printf '\n===== piweb-ctl start %s role=%s build=%s src=%s =====\n' \
      "$(now)" "$ROLE" "$build" "$SRC" >> "$LOG" || return 1
  info "$ROLE(:$PORT) 启动  src=$SRC  data=$AGENT_DIR"
  # exec 保证 $! 就是服务 PID，而不是等待子进程的 shell。
  (
    cd "$SRC" || exit 1
    exec env -u PI_CODING_AGENT_DIR -u PI_WEB_HOSTNAME -u PI_WEB_PASSWORD -u PI_WEB_ALLOWED_HOSTS \
        -u PIWEB_DETACHED -u PIWEB_RESUME_EXCLUDE -u PIWEB_RESUME_AFTER_SWITCH \
        PI_CODING_AGENT_DIR="$AGENT_DIR" \
        PI_WEB_PASSWORD="$(cat "$PW_FILE")" \
        PI_WEB_ALLOWED_HOSTS="$ALLOWED_HOSTS" \
        PIWEB_ROLE="$ROLE" \
        nohup ./node_modules/.bin/next start -H "$BIND" -p "$PORT"
  ) >> "$LOG" 2>&1 < /dev/null &
  pid=$!
  disown "$pid" 2>/dev/null || :
  if ! birth=$(next_identity "$pid" birth); then
    pid_exited "$pid" || die "无法核对本次启动的 pid $pid"
    require_idle; return 1
  fi
  hist "launch $ROLE :$PORT pid=$pid src=$SRC id=$birth" || die "无法记录启动实例 pid $pid"
  if start_ready "$pid" "$birth" "$build"; then return 0; fi
  info "$ROLE(:$PORT) pid $pid 启动验证失败，清理本次实例，见 $LOG"
  do_stop "$pid" "$birth" || die "启动失败且未能安全清理 pid $pid"
  return 1
}

do_build() {
  [ "$ROLE" = "staging" ] || die "build 只允许在 staging 上执行（prod 换版本用 switch）"
  ensure_node
  [ -x "$SRC/node_modules/.bin/next" ] || die "$SRC/node_modules 缺 next，请先 npm install"
  local release=""
  if github_enabled; then release=$(github_sync revision "$SRC"); fi
  do_stop
  info "staging 构建中  src=$SRC  日志=$BUILD_LOG"
  local t0 t1 rc=0
  t0=$(date +%s)
  ( cd "$SRC" && ./node_modules/.bin/next build --webpack ) > "$BUILD_LOG" 2>&1 || rc=$?
  t1=$(date +%s)
  if [ "$rc" != "0" ]; then
    hist "build staging FAIL rc=$rc $((t1-t0))s src=$SRC"
    tail -40 "$BUILD_LOG" >&2
    die "构建失败（$((t1-t0))s），staging 保持停止；prod 未受影响。日志: $BUILD_LOG"
  fi
  if [ -n "$release" ]; then github_sync stamp "$SRC" "$release"; fi
  hist "build staging OK $((t1-t0))s build=$(cat "$SRC/.next/BUILD_ID") src=$SRC"
  info "构建成功 $((t1-t0))s  BUILD_ID=$(cat "$SRC/.next/BUILD_ID")"
  do_start
}

do_test() {
  ensure_node
  local out="$PIWEB_HOME/logs/test-$ROLE.log" fails="$PIWEB_HOME/logs/test-$ROLE.failures" base="$PIWEB_HOME/test-baseline.failures" rc=0
  if [ "$ROLE" = staging ]; then
    local suite
    for suite in "$SRC"/ops/piweb-*.test.py; do
      if [ -f "$suite" ]; then python3 -B "$suite"; fi
    done
    if [ -f "$SRC/integrations/pi-mac-notify/notify.test.mjs" ]; then
      node --experimental-strip-types --test "$SRC/integrations/pi-mac-notify/notify.test.mjs"
    fi
  fi
  info "$ROLE: npm test  (cwd=$SRC)  → $out"
  ( cd "$SRC" && npm test ) > "$out" 2>&1 || rc=$?
  grep -E '^# (tests|pass|fail) ' "$out" | tr '\n' ' '; echo
  sed -n 's/^not ok [0-9]* - //p' "$out" | sort > "$fails"
  if [ "$rc" != 0 ] && [ ! -s "$fails" ]; then
    info "✗ npm test 失败且没有基线可比较的结果，见 $out"
    return 1
  fi
  if [ "${1:-}" = "--save-baseline" ]; then
    cp "$fails" "$base"; info "已保存基线: $(wc -l < "$base" | tr -d ' ') 个已知失败 → $base"; return 0
  fi
  if [ -f "$base" ]; then
    local newf fixed
    # A saved baseline may have been sorted under another locale.
    newf=$(LC_ALL=C comm -13 <(LC_ALL=C sort "$base") <(LC_ALL=C sort "$fails"))
    fixed=$(LC_ALL=C comm -23 <(LC_ALL=C sort "$base") <(LC_ALL=C sort "$fails"))
    [ -z "$fixed" ] || { info "相对基线修复了:"; echo "$fixed" | sed 's/^/    ✓ /'; }
    if [ -n "$newf" ]; then
      info "✗ 相对基线新增失败:"; echo "$newf" | sed 's/^/    ✗ /'
      hist "test  $ROLE NEW-FAILURES $(echo "$newf" | wc -l | tr -d ' ') src=$SRC"
      return 1
    fi
    info "✓ 无新增失败（基线已知 $(wc -l < "$base" | tr -d ' ') 个）"
    hist "test  $ROLE OK-vs-baseline src=$SRC"
    return 0
  fi
  info "没有基线文件，原始 rc=${rc}。用 'test --save-baseline' 保存当前失败集为基线"
  return $rc
}

role_status_line() {
  load_role "$1"
  local pid code build since cwd
  pid=$(listener_pid "$PORT")
  build=$(cat "$SRC/.next/BUILD_ID" 2>/dev/null || echo "-")
  if [ -n "$pid" ]; then
    code=$(http_code "$PORT")
    since=$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/^ *//')
    cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)
    printf '%-8s :%-6s pid=%-6s http=%s  since=%s\n' "$ROLE" "$PORT" "$pid" "$code" "$since"
    printf '%-8s        src=%s  build=%s\n' "" "$SRC" "$build"
    printf '%-8s        data=%s\n' "" "$AGENT_DIR"
    if [ -n "$cwd" ] && [ "$cwd" != "$SRC" ]; then
      printf '%-8s        ⚠ 进程实际 cwd=%s ≠ src（可能是旧方式启动的）\n' "" "$cwd"
    fi
  else
    printf '%-8s :%-6s 未运行\n' "$ROLE" "$PORT"
    printf '%-8s        src=%s  build=%s\n' "" "$SRC" "$build"
    printf '%-8s        data=%s\n' "" "$AGENT_DIR"
  fi
}

do_status_all() { sanity_src; role_status_line prod; echo; role_status_line staging; }

do_which() {
  sanity_src
  echo "prod    -> $(cat "$PIWEB_HOME/prod.src")"
  echo "staging -> $(cat "$PIWEB_HOME/staging.src")"
}

do_sync_data() {
  local P_DIR S_DIR
  load_role prod;    P_DIR="$AGENT_DIR"
  load_role staging; S_DIR="$AGENT_DIR"
  [ -d "$P_DIR" ] || die "prod 数据目录不存在: $P_DIR"
  require_idle
  mkdir -p "$S_DIR"
  info "sync-data  $P_DIR  →  $S_DIR"
  info "  保留 staging 自己的: feishu-app.json feishu-state.json feishu-receipts-*.json web-push.json；跳过 *.bak*"
  # Receipt pages and their state-file checksums are a single per-bot registry.
  rsync -a --delete \
    --exclude 'feishu-app.json' --exclude 'feishu-state.json' --exclude 'feishu-receipts-*.json' --exclude 'web-push.json' \
    --exclude 'pi-web-session-index.json' \
    --exclude '*.bak' --exclude '*.bak.*' --exclude '*.bak-*' --exclude 'sessions.bak*' \
    "$P_DIR/" "$S_DIR/"
  # 索引只是按路径做指纹的缓存，带着 prod 路径没意义，删掉让 staging 首次扫描重建
  rm -f "$S_DIR/pi-web-session-index.json"
  # 把数据里嵌的 prod 绝对路径（会话 cwd、remote-workspace anchorDir 等）改写成 staging 的，
  # 否则 staging 会把远程工作区判成本地目录、把 prod 的目录当成自己的
  local n pd sd
  pd=$(printf '%s' "$P_DIR" | tr '/' '-'); sd=$(printf '%s' "$S_DIR" | tr '/' '-')
  n=$(LC_ALL=C grep -rlF --exclude='feishu-*.json' -e "$P_DIR" -e "$pd" "$S_DIR" 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" != "0" ]; then
    LC_ALL=C grep -rlF --null --exclude='feishu-*.json' -e "$P_DIR" -e "$pd" "$S_DIR" 2>/dev/null \
      | P="$P_DIR" S="$S_DIR" PD="$pd" SD="$sd" xargs -0 perl -pi -e 's/\Q$ENV{P}\E/$ENV{S}/g; s/\Q$ENV{PD}\E/$ENV{SD}/g'
    info "  已改写 $n 个文件中的 prod 路径/目录编码 → staging"
  fi
  # sessions/ 下的子目录名是 cwd 的横线编码（/a/b → --a-b--），SDK 按 cwd 算目录名找会话，也要跟着改
  local d nd m=0
  for d in "$S_DIR"/sessions/*"$pd"*/; do
    [ -d "$d" ] || continue
    d="${d%/}"; nd="$(dirname "$d")/$(basename "$d" | sed "s|$pd|$sd|")"
    if [ -e "$nd" ]; then mv "$d"/* "$nd"/ 2>/dev/null || true; rmdir "$d"; else mv "$d" "$nd"; fi
    m=$((m+1))
  done
  [ "$m" = "0" ] || info "  已重命名 $m 个 sessions 子目录以匹配 staging cwd"
  if [ -f "$S_DIR/feishu-app.json" ]; then
    info "  staging 飞书 bot: $(python3 -c "import json;print(json.load(open('$S_DIR/feishu-app.json'))['appId'])" 2>/dev/null || echo '?')"
  else
    info "  ⚠ staging 没有 feishu-app.json，飞书桥不会启用"
  fi
  hist "sync  prod→staging $P_DIR → $S_DIR"
  info "完成"
}

do_swap() {
  # $1 = switch|rollback
  sanity_src
  local kind="$1" p s resume_enabled=1 resume_exclude=""
  shift
  while [ "$#" -gt 0 ]; do
    [ "$kind" = "switch" ] || die "rollback 不接收续跑选项"
    case "$1" in
      --no-resume) resume_enabled=0; shift ;;
      --resume-exclude)
        [ "$#" -ge 2 ] && [ -n "$2" ] && [[ "$2" != --* ]] || die "--resume-exclude 需要会话 ID"
        resume_exclude="$resume_exclude,$2"
        shift 2 ;;
      *) die "未知切换选项: $1" ;;
    esac
  done
  p=$(cat "$PIWEB_HOME/prod.src" | tr -d '[:space:]')
  s=$(cat "$PIWEB_HOME/staging.src" | tr -d '[:space:]')
  [ -f "$s/.next/BUILD_ID" ] || die "$s 没有可用构建，不能切到它"

  load_role prod
  self_guard "$PORT"

  if [ "$kind" = "switch" ]; then
    load_role staging
    local spid
    spid=$(listener_pid "$PORT")
    if [ "${FORCE:-0}" != "1" ]; then
      [ -n "$spid" ] || die "staging(:$PORT) 没在跑，无法确认它健康。先 staging start 验收，或 FORCE=1"
      local code; code=$(http_code "$PORT")
      case "$code" in 200|30*) ;; *) die "staging(:$PORT) http=$code 不健康，拒绝切换（FORCE=1 可强制）";; esac
    fi
  fi

  # Pin the tested build BEFORE interrupting anyone, never look up a moving
  # branch from a resumed agent. No GitHub network requests before recovery.
  local release=""
  if [ "$kind" = "switch" ] && github_enabled; then
    release=$(github_sync check "$s") || die "无法确认已提交的构建，保留当前 prod"
  fi
  local resume_helper="$PIWEB_HOME/piweb-resume-after-switch.py" resume_snapshot='[]'
  info "$kind: prod $p  →  $s"
  # do_swap 在 if/! 中被调用时，Bash 不会用 set -e 阻断后续的目录交换。
  load_role staging
  do_stop || die "$kind 中止：staging 停止失败"
  load_role prod
  if [ "$kind" = "switch" ] && [ "$resume_enabled" = "1" ] && [ -f "$resume_helper" ]; then
    if command -v python3 >/dev/null 2>&1 && [ -n "$(listener_pid "$PORT")" ]; then
      # Recovery options belong to this controller call, not to the server
      # environment inherited by every tool in the next generation.
      resume_snapshot=$(PIWEB_RESUME_EXCLUDE="$resume_exclude" python3 "$resume_helper" snapshot "$PORT" "$PW_FILE") || resume_snapshot='[]'
    fi
  fi
  do_stop || die "$kind 中止：prod 停止失败"

  echo "$s" > "$PIWEB_HOME/prod.src"
  echo "$p" > "$PIWEB_HOME/staging.src"
  hist "$kind prod: $p -> $s   (staging 现为 ${p}，保留其 .next 作回滚)"

  load_role prod
  # 不能用子 shell 吞掉清理失败的 die；仅可恢复的启动失败返回 1。
  if ! do_start; then
    require_idle
    info "⚠ 新 prod 起不来，自动回滚到 $p"
    echo "$p" > "$PIWEB_HOME/prod.src"
    echo "$s" > "$PIWEB_HOME/staging.src"
    hist "$kind FAILED, auto-rollback prod -> $p"
    load_role prod
    do_start || die "$kind 失败，旧 prod 也未能启动，见 $LOG"
    die "$kind 失败，已回滚。见 $PIWEB_HOME/logs/prod.log"
  fi
  if [ "$resume_snapshot" != '[]' ]; then
    printf '%s\n' "$resume_snapshot" | PIWEB_RESUME_EXCLUDE="$resume_exclude" python3 "$resume_helper" resume "$PORT" "$PW_FILE" \
      || info "会话自动续跑检查失败；新 prod 已启动，请查看日志并按需手动继续"
  fi
  if [ -n "$release" ]; then
    info "会话恢复检查结束，正在同步 GitHub：$release"
    if github_sync release "$s" "$release"; then
      hist "github verified source=$release"
    else
      hist "github FAILED source=$release (prod healthy; see github status)"
      info "⚠ prod 已就绪，GitHub 同步失败。检查 github status 后用 github retry，不要重复切换。"
    fi
  fi
  echo
  do_which
  echo
  info "staging 已停，目录 $p 的 .next 保留为回滚包。回滚: piweb-ctl.sh rollback"
}

usage() { sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

# ---------------------------------------------------------------- main
args=()
for a in "$@"; do
  if [ "$a" = "--detach" ]; then DETACH=1; else args+=("$a"); fi
done
if [ "${#args[@]}" -gt 0 ]; then set -- "${args[@]}"; else set --; fi

[ $# -ge 1 ] || usage 1
case "$1" in
  -h|--help|help) usage ;;
  status)   do_status_all; if github_enabled; then github_sync status; fi ;;
  github)
    case "${2:-status}" in
      status|retry) github_sync "${2:-status}" ;;
      *) die "用法: github status|retry" ;;
    esac ;;
  which)    do_which ;;
  sync-data) do_sync_data ;;
  switch|rollback) kind="$1"; shift; do_swap "$kind" "$@" ;;
  history)  tail -n "${2:-20}" "$PIWEB_HOME/history.log" 2>/dev/null || true ;;
  prod|staging)
    load_role "$1"; sanity_src
    case "${2:-status}" in
      status)  role_status_line "$ROLE" ;;
      start)   do_start ;;
      stop)    prod_ok stop;    do_stop ;;
      restart) prod_ok restart; do_stop; do_start ;;
      build)   prod_ok build;   do_build ;;
      test)    do_test "${3:-}" ;;
      log)     tail -n "${3:-50}" "$LOG" ;;
      *) die "未知动作: $2（start|stop|restart|status|build|test|log）" ;;
    esac ;;
  *) die "未知命令: $1（见 --help）" ;;
esac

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
  c=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/" 2>/dev/null) || true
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
  local port="$1" pid
  pid=$(listener_pid "$port")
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
do_stop() {
  local pid
  pid=$(listener_pid "$PORT")
  if [ -z "$pid" ]; then info "$ROLE(:$PORT) 未运行"; return 0; fi
  self_guard "$PORT"
  info "$ROLE(:$PORT) 停止 pid $pid"
  kill "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 20); do
    [ -z "$(listener_pid "$PORT")" ] && break
    sleep 1
  done
  if [ -n "$(listener_pid "$PORT")" ]; then
    info "$ROLE(:$PORT) 20s 未退出，SIGKILL"
    kill -9 "$pid" 2>/dev/null || true
    sleep 1
  fi
  hist "stop  $ROLE :$PORT pid=$pid src=$SRC"
}

do_start() {
  ensure_node
  [ -d "$SRC" ] || die "源码目录不存在: $SRC"
  [ -f "$SRC/.next/BUILD_ID" ] || die "$SRC/.next 没有可用构建（缺 BUILD_ID）。staging 请先 build"
  [ -x "$SRC/node_modules/.bin/next" ] || die "$SRC/node_modules 缺 next，请先 npm install"
  [ -f "$PW_FILE" ] || die "缺密码文件 $PW_FILE"
  [ -d "$AGENT_DIR" ] || die "数据目录不存在: $AGENT_DIR"
  local pid
  pid=$(listener_pid "$PORT")
  [ -z "$pid" ] || die "$ROLE(:$PORT) 已在运行 pid ${pid}，请用 restart"

  printf '\n===== piweb-ctl start %s role=%s build=%s src=%s =====\n' \
      "$(now)" "$ROLE" "$(cat "$SRC/.next/BUILD_ID" 2>/dev/null || echo -)" "$SRC" >> "$LOG"
  info "$ROLE(:$PORT) 启动  src=$SRC  data=$AGENT_DIR"
  (
    cd "$SRC"
    env -u PI_CODING_AGENT_DIR -u PI_WEB_HOSTNAME -u PI_WEB_PASSWORD -u PI_WEB_ALLOWED_HOSTS \
        -u PIWEB_DETACHED -u PIWEB_RESUME_EXCLUDE -u PIWEB_RESUME_AFTER_SWITCH \
        PI_CODING_AGENT_DIR="$AGENT_DIR" \
        PI_WEB_PASSWORD="$(cat "$PW_FILE")" \
        PI_WEB_ALLOWED_HOSTS="$ALLOWED_HOSTS" \
        PIWEB_ROLE="$ROLE" \
        nohup ./node_modules/.bin/next start -H "$BIND" -p "$PORT" >> "$LOG" 2>&1 < /dev/null &
    disown
  )
  local i
  for i in $(seq 1 40); do
    [ -n "$(listener_pid "$PORT")" ] && break
    sleep 1
  done
  pid=$(listener_pid "$PORT")
  [ -n "$pid" ] || { tail -20 "$LOG" >&2; die "$ROLE(:$PORT) 40s 内未监听，见 $LOG"; }
  sleep 2
  local code
  code=$(http_code "$PORT")
  hist "start $ROLE :$PORT pid=$pid build=$(cat "$SRC/.next/BUILD_ID") http=$code src=$SRC"
  case "$code" in
    200|30*) info "$ROLE(:$PORT) 就绪 pid=$pid http=$code" ;;
    *)       tail -20 "$LOG" >&2; die "$ROLE(:$PORT) 起来了但 http=${code}，见 $LOG" ;;
  esac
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
    local suite peer
    # Exercise both real SDK installs with synthetic data only. A deliberate
    # SDK upgrade can change the prefix, so compare only like versions.
    peer=$(tr -d '\n' < "$PIWEB_HOME/prod.src")
    if [ -f "$SRC/lib/stable-pi-docs.test.mjs" ]; then
      if node -e 'const version = dir => require(dir + "/node_modules/@earendil-works/pi-coding-agent/package.json").version; process.exit(version(process.argv[1]) === version(process.argv[2]) ? 0 : 1)' "$SRC" "$peer"; then
        info "检查两个 SDK 的续跑请求前缀（离线）"
        (cd "$SRC" && PIWEB_TEST_SDK_PEER="$peer" node --experimental-strip-types --test --test-timeout=40000 lib/stable-pi-docs.test.mjs)
      else
        info "⚠ SDK 版本不同或缺失，需单独确认缓存迁移成本"
      fi
    fi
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
  [ -z "$(listener_pid "$PORT")" ] || die "staging(:$PORT) 正在运行，先 stop 再 sync-data"
  mkdir -p "$S_DIR"
  info "sync-data  $P_DIR  →  $S_DIR"
  info "  保留 staging 自己的: feishu-app.json feishu-state.json web-push.json；跳过 *.bak*"
  rsync -a --delete \
    --exclude 'feishu-app.json' --exclude 'feishu-state.json' --exclude 'web-push.json' \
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
  load_role staging; do_stop
  load_role prod
  if [ "$kind" = "switch" ] && [ "$resume_enabled" = "1" ] && [ -f "$resume_helper" ]; then
    if command -v python3 >/dev/null 2>&1 && [ -n "$(listener_pid "$PORT")" ]; then
      # Recovery options belong to this controller call, not to the server
      # environment inherited by every tool in the next generation.
      resume_snapshot=$(PIWEB_RESUME_EXCLUDE="$resume_exclude" python3 "$resume_helper" snapshot "$PORT" "$PW_FILE") || resume_snapshot='[]'
    fi
  fi
  do_stop

  echo "$s" > "$PIWEB_HOME/prod.src"
  echo "$p" > "$PIWEB_HOME/staging.src"
  hist "$kind prod: $p -> $s   (staging 现为 ${p}，保留其 .next 作回滚)"

  load_role prod
  if ! ( do_start ); then
    info "⚠ 新 prod 起不来，自动回滚到 $p"
    echo "$p" > "$PIWEB_HOME/prod.src"
    echo "$s" > "$PIWEB_HOME/staging.src"
    hist "$kind FAILED, auto-rollback prod -> $p"
    load_role prod
    do_start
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

"""仅加载函数；用临时目录模拟控制器日志及角色，不接触实际服务。"""
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import unittest


OPS = Path(__file__).resolve().parent
CTL = (OPS / 'piweb-ctl.sh').read_text().split('# ---------------------------------------------------------------- main')[0]
SETUP = r'''
ROLE=staging SRC=$PWD
inside_pid() { return 1; }
'''


def run_ctl(body, home=None, **env):
    if home is None:
        with tempfile.TemporaryDirectory() as root:
            return run_ctl(body, root, **env)
    return subprocess.run(
        ['/bin/bash', '-c', CTL + SETUP + body], cwd=OPS,
        env=dict(PATH=os.environ['PATH'], PIWEB_HOME=home, **env),
        text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=15,
    )


# 所有信号和进程查询均为模拟。用 if 调用以覆盖 Bash 在函数内禁用 errexit 的情况。
MOCK = r'''
PORT=12345 phase=start
case "$CASE" in
  empty|untracked) ;;
  old) echo "2026-03-03 12:00:03  start staging :12345 pid=42 build=x http=200 src=$SRC" >> "$PIWEB_HOME/history.log" ;;
  reused) hist "launch staging :12345 pid=42 src=$SRC id=$EUID Tue Mar 3 12:00:01 2026" ;;
  stopped) hist "launch staging :12345 pid=42 src=$SRC id=$EUID Tue Mar 3 12:00:00 2026"; hist "stop  staging :12345 pid=42 src=$SRC" ;;
  other) hist "launch staging :12345 pid=43 src=$SRC id=$EUID Tue Mar 3 12:00:00 2026" ;;
  *) hist "launch staging :12345 pid=42 src=$SRC id=$EUID Tue Mar 3 12:00:00 2026" ;;
esac
sleep() { :; }
lsof() {
  if [ "$1" = -a ]; then
    if [ "$phase:$CASE" = TERM:cwd ]; then echo n/; else echo "n$PWD"; fi
    return 0
  fi
  case "$phase:$CASE" in
    start:empty) return 1 ;;
    start:bad) echo -42 ;;
    start:many) printf '42\n43\n' ;;
    start:*) echo 42 ;;
    TERM:takeover|KILL:late) echo 43 ;;
    TERM:probe) echo error >&2; return 1 ;;
    TERM:bound) echo 42 ;;
    *) return 1 ;;
  esac
}
ps() {
  if [ "$4" = stat= ]; then
    case "$phase:$CASE" in
      TERM:unknown) return 2 ;;
      start:*|TERM:*|KILL:stuck|KILL:denyKILL) echo S ;;
      *) echo Z ;;
    esac
    return 0
  fi
  local uid=$EUID year=2026 title='next-server (v16.1.0)'
  case "$phase:$CASE" in
    start:ssh) title='ssh -L 12345:localhost:80 next-server' ;;
    TERM:name) title=node ;;
    TERM:owner) uid=$((EUID+1)) ;;
    TERM:reuse) year=2027 ;;
    TERM:missing) return 1 ;;
  esac
  echo "$uid Tue Mar  3 12:00:00 $year $title"
}
kill() {
  echo "SIGNAL $*"
  phase=${1#-}
  [ "$CASE" != "deny$phase" ]
}
'''


class SyncData(unittest.TestCase):
    def test_keeps_both_slots_of_feishu_receipts_with_their_own_registry(self):
        with tempfile.TemporaryDirectory() as root:
            prod, staging = (Path(root) / role for role in ('prod', 'staging'))
            prod.mkdir()
            staging.mkdir()
            for name in ('feishu-state.json', 'feishu-receipts-abc-01-0.json'):
                (prod / name).write_text('prod')
                (staging / name).write_text('staging')
            (prod / 'feishu-receipts-def-02-0.json').write_text('prod')
            (staging / 'feishu-receipts-abc-01-1.json').write_text('staging')
            (prod / 'fixture.txt').write_text(str(prod))
            result = run_ctl('''
load_role() { AGENT_DIR="$PIWEB_HOME/$1"; }
require_idle() { :; }
do_sync_data
''', root)
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertEqual((staging / 'fixture.txt').read_text(), str(staging))
            self.assertFalse((staging / 'feishu-receipts-def-02-0.json').exists())
            for name in ('feishu-state.json', 'feishu-receipts-abc-01-0.json', 'feishu-receipts-abc-01-1.json'):
                self.assertEqual((staging / name).read_text(), 'staging')


class Retire(unittest.TestCase):
    def test_long_connection(self):
        # 独立 Node 子进程，只在回环随机端口监听。TERM 后关闭监听，保留已接入的连接。
        server = r'''
          process.title = 'next-server (v16.1.0)';
          const server = require('net').createServer(socket => {
            process.on('SIGTERM', () => {
              server.close();
              socket.write('T');
              if (process.argv[1] === 'grace') setTimeout(() => socket.destroy(), 150);
            });
            socket.write('R');
          });
          server.listen(0, '127.0.0.1', () => console.log(server.address().port));
        '''
        for mode, expected in [('grace', 0), ('linger', -9)]:
            with self.subTest(mode=mode), subprocess.Popen(
                ['node', '-e', server, mode], cwd=OPS, stdout=subprocess.PIPE,
                env={'PATH': os.environ['PATH']},
            ) as child:
                try:
                    port = int(child.stdout.readline())
                    with socket.create_connection(('127.0.0.1', port), timeout=3) as conn:
                        self.assertEqual(conn.recv(1), b'R')
                        shell = r'''
                          lsof() {
                            if [ "$1" = -nP ]; then command lsof -a -p "$CHILD" "$@"
                            else command lsof "$@"; fi
                          }
                          kill() {
                            [ "$#" = 2 ] && [ "$2" = "$CHILD" ] || die 'unexpected target'
                            builtin kill "$@"
                          }
                          sleep() { if [ "$STEP" = interrupt ]; then exit 77; fi; /bin/sleep 0.05; }
                          if [ "$STEP" != retry ]; then
                            id=$(next_identity "$CHILD")
                            [ "${id%%|*}" = "$(next_identity "$CHILD" birth)" ] || exit 78
                            hist "start staging :$PORT pid=$CHILD build=x http=200 src=$SRC id=$id"
                          fi
                          do_stop
                        '''
                        with tempfile.TemporaryDirectory() as home:
                            args = dict(PORT=str(port), CHILD=str(child.pid))
                            if mode == 'linger':
                                first = run_ctl(shell, home, STEP='interrupt', **args)
                                self.assertEqual(first.returncode, 77, first.stdout)
                                self.assertEqual(conn.recv(1), b'T')
                                blocked = run_ctl('retire_listener() { :; }; require_idle', home, **args)
                                self.assertNotEqual(blocked.returncode, 0)
                            result = run_ctl(shell, home, STEP='retry' if mode == 'linger' else 'stop', **args)
                        self.assertEqual(result.returncode, 0, result.stdout)
                        self.assertEqual(child.poll(), expected, result.stdout)
                        self.assertEqual(conn.recv(1), b'T')
                        self.assertEqual(conn.recv(1), b'')
                finally:
                    if child.poll() is None:
                        child.kill()

    def test_signals(self):
        for case, signals in [('empty', []), ('bound', ['-TERM 42', '-KILL 42'])]:
            result = run_ctl(MOCK + 'do_stop', CASE=case)
            self.assertEqual(result.returncode, 0, result.stdout)
            self.assertEqual([s[7:] for s in result.stdout.splitlines() if s.startswith('SIGNAL ')], signals)

    def test_start_and_rollback(self):
        # 假 next 仅输出 exec 后的 PID，监听、HTTP 和信号都在临时环境内模拟。
        swap = r'''
          FORCE=1 PORT=12345 BIND=127.0.0.1 ALLOWED_HOSTS='' AGENT_DIR=$PIWEB_HOME dead=0
          load_role() {
            ROLE=$1; SRC=$(<"$PIWEB_HOME/$ROLE.src")
            PW_FILE=$SRC/.next/BUILD_ID LOG=$SRC/log
          }
          self_guard() { :; }
          sleep() { /bin/sleep 0.02; }
          ps() {
            if [ "$4" = stat= ]; then
              if [ "$2" = "$dead" ]; then echo Z; else echo S; fi
            else echo "$EUID Tue Mar 3 12:00:00 2026 next-server (v16.1.0)"; fi
          }
          lsof() { echo "n$SRC"; }
          retire_listener() {
            [ -f "$LOG" ] || return 0
            local child
            child=$(awk '/^[0-9]+$/ {print}' "$LOG") || return 1
            [ -n "$child" ] && [ "$child" != "$dead" ] || return 0
            if [ "$CASE" = foreign ] || { [ "$CASE" = after ] && grep -q probe "$PIWEB_HOME/history.log"; }; then
              echo 99999999
            else echo "$child"; fi
          }
          http_code() {
            hist "probe $SRC"
            if [[ "$SRC" = */new && "$CASE" != after && "$CASE" != ok ]]; then echo 503; else echo 200; fi
          }
          kill() { echo "SIGNAL $*"; if [ "$CASE" != stuck ]; then dead=$2; fi; }
          do_swap switch --no-resume
        '''
        for case in ('ok', 'foreign', 'after', 'unhealthy', 'stuck'):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as home:
                root = Path(home)
                for role, name in [('prod', 'old'), ('staging', 'new')]:
                    src = root / name
                    (root / (role + '.src')).write_text(str(src))
                    (src / '.next').mkdir(parents=True)
                    (src / '.next/BUILD_ID').write_text(name)
                    stub = src / 'node_modules/.bin/next'
                    stub.parent.mkdir(parents=True)
                    stub.write_text('#!/bin/sh\necho $$\n')
                    stub.chmod(0o700)
                result = run_ctl(swap, home, CASE=case)
                log = (root / 'history.log').read_text()
                pid = (root / 'new/log').read_text().splitlines()[-1]
                self.assertIn(f'launch prod :12345 pid={pid} ', log, result.stdout)
                self.assertEqual(result.returncode == 0, case == 'ok', result.stdout)
                self.assertEqual('已回滚' in result.stdout, case == 'unhealthy', result.stdout)
                if case == 'unhealthy':
                    self.assertIn(f'SIGNAL -TERM {pid}', result.stdout)
                    self.assertLess(log.index('stop  prod'), log.index('auto-rollback'))
                    self.assertIn('build=old http=200', log)
                elif case == 'stuck':
                    self.assertIn(f'SIGNAL -KILL {pid}', result.stdout)
                    self.assertNotIn('auto-rollback', log)
                else:
                    self.assertNotIn('SIGNAL', result.stdout)
                    self.assertEqual('start prod' in log, case == 'ok')
                    self.assertEqual('probe ' in log, case != 'foreign')

    def test_refusals_block_switch(self):
        swap = r'''
          sanity_src() { :; }
          cat() { echo "$PWD"; }
          [() { if [[ "$1" = -f && "$2" = */.next/BUILD_ID ]]; then return 0; fi; builtin [ "$@"; }
          load_role() { ROLE=$1; }
          self_guard() { :; }
          listener_pid() { echo 42; }
          http_code() { echo 200; }
          do_start() { echo UNEXPECTED; }
          case "$CASE" in
            staging|prod) do_stop() { [ "$ROLE" != "$CASE" ]; } ;;
          esac
          if do_swap switch --no-resume; then echo UNEXPECTED; fi
          echo UNEXPECTED
        '''
        no_signal = ('staging', 'prod', 'bad', 'many', 'ssh', 'other', 'untracked', 'old', 'reused', 'stopped')
        for case in no_signal + ('owner', 'reuse', 'cwd', 'name', 'missing', 'takeover',
                                 'probe', 'unknown', 'denyTERM', 'denyKILL', 'stuck', 'late'):
            with self.subTest(case=case):
                result = run_ctl(MOCK + swap, CASE=case)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertIn('[piweb] ✗', result.stdout)
                self.assertNotIn('UNEXPECTED', result.stdout)
                self.assertNotIn('自动回滚', result.stdout)
                signals = [] if case in no_signal else ['-TERM 42']
                if case in ('denyKILL', 'stuck', 'late'):
                    signals.append('-KILL 42')
                self.assertEqual([s[7:] for s in result.stdout.splitlines() if s.startswith('SIGNAL ')],
                                 signals, result.stdout)


if __name__ == '__main__':
    unittest.main()

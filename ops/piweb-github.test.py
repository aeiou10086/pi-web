"""Offline integration: disposable git repositories, no service or GitHub calls."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

OPS = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('sync', OPS / 'piweb-github.py')
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)
git = sync.git


class Release(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        env = patch.dict(os.environ, HOME=str(self.root), XDG_CONFIG_HOME=str(self.root), PIWEB_HOME=str(self.root))
        env.start()
        self.addCleanup(env.stop)
        self.src, self.remote = self.root / 'src', self.root / 'public.git'
        sync.HOME, sync.QUEUE = self.root, self.root / 'github.git'
        git(self.root, 'init', '--bare', str(self.remote))
        git(self.root, 'init', str(self.src))
        git(self.src, 'config', 'user.name', os.getenv('GIT_CONFIG_VALUE_0', 'Test'))
        git(self.src, 'config', 'user.email', os.getenv('GIT_CONFIG_VALUE_1', 'test@example.org'))
        (self.src / '.gitignore').write_text('.next/\n')
        self.base = self.commit('public')
        git(self.src, 'push', self.remote.as_uri(), 'HEAD:' + sync.MAIN)
        with self.assertRaises(ValueError):
            git(self.src, 'remote', 'add', 'fork', 'https://github.com/another/repo')
            sync.fork(self.src, 'example/repo')
        fake = patch.object(sync, 'fork', return_value=self.remote.as_uri())
        fake.start()
        self.addCleanup(fake.stop)
        sync.setup(self.src, 'example/repo', self.base)
        self.private = self.commit('unpublished draft')
        self.pin = self.commit('reviewed')
        (self.src / '.next').mkdir()
        (self.src / '.next/BUILD_ID').write_text('A')
        sync.stamp(self.src, self.pin)

    def commit(self, content):
        (self.src / 'file').write_text(content)
        git(self.src, 'add', '.gitignore', 'file')
        git(self.src, 'commit', '-m', 'local-only')
        return git(self.src, 'rev-parse', 'HEAD')

    def test_dirty_untracked_and_stale_build_rejected(self):
        self.assertEqual(sync.check(self.src), self.pin)
        f = self.src / 'draft'
        f.write_text('not reviewed')
        with self.assertRaises(ValueError):
            sync.check(self.src)
        f.unlink()
        (self.src / '.next/BUILD_ID').write_text('B')
        with self.assertRaises(ValueError):
            sync.check(self.src)
        (self.src / '.next/BUILD_ID').write_text('A')
        self.commit('after build')
        with self.assertRaises(ValueError):
            sync.check(self.src)

    def test_only_pinned_tree_reaches_remote_and_retry_is_idempotent(self):
        self.commit('edited by resumed session')
        sync.run(['release', str(self.src), self.pin])
        public = sync.remote_head()
        self.assertEqual(git(self.remote, 'rev-parse', public + '^'), self.base)
        self.assertEqual(git(self.remote, 'show', public + ':file'), 'reviewed')
        self.assertNotIn(self.private, git(self.remote, 'rev-list', '--all'))
        self.assertEqual(git(self.remote, 'rev-parse', public + '^{tree}'), git(self.src, 'rev-parse', self.pin + '^{tree}'))
        sync.run(['retry'])
        sync.run(['release', str(self.src), self.pin])
        self.assertEqual(sync.remote_head(), public)

    def test_pack_failure_keeps_pin_for_retry(self):
        with patch.object(sync, 'queue', side_effect=RuntimeError), self.assertRaises(RuntimeError):
            sync.run(['release', str(self.src), self.pin])
        self.assertEqual(len(list(sync.QUEUE.glob('pending-*.json'))), 1)
        self.commit('unreleased edit')
        sync.run(['retry'])
        self.assertFalse(list(sync.QUEUE.glob('pending-*.json')))
        self.assertEqual(git(self.remote, 'show', sync.MAIN + ':file'), 'reviewed')

    def test_offline_queue_then_catch_up_and_refuse_divergence(self):
        with patch.object(sync, 'remote_head', side_effect=RuntimeError), patch.object(sync.time, 'sleep'), self.assertRaises(RuntimeError):
            sync.run(['release', str(self.src), self.pin])
        pending = git(sync.QUEUE, 'rev-parse', sync.TIP)
        self.assertNotEqual(pending, self.base)
        self.assertEqual(sync.remote_head(), self.base)
        sync.run(['release', str(self.src), self.commit('new version')])
        self.assertEqual(git(self.remote, 'rev-parse', sync.MAIN + '^'), pending)
        git(self.remote, 'config', 'user.name', git(self.src, 'config', 'user.name'))
        git(self.remote, 'config', 'user.email', git(self.src, 'config', 'user.email'))
        new = git(self.remote, 'commit-tree', sync.MAIN + '^{tree}', '-p', sync.MAIN, '-m', 'other editor')
        git(self.remote, 'update-ref', sync.MAIN, new)
        with patch.object(sync.time, 'sleep'), self.assertRaises(RuntimeError):
            sync.run(['release', str(self.src), self.commit('local change')])
        self.assertEqual(sync.remote_head(), new)

    def test_switch_hooks_and_rollback(self):
        # Exercise the actual do_swap with process control stubbed out.
        script = (OPS / 'piweb-ctl.sh').read_text().split('# ---------------------------------------------------------------- main')[0]
        (self.root / 'piweb-resume-after-switch.py').write_text('import sys\nprint(sys.argv[1],file=sys.stderr)\nif sys.argv[1]=="snapshot":print("[1]")\n')
        old = self.root / 'old'
        (old / '.next').mkdir(parents=True)
        (old / '.next/BUILD_ID').write_text('B')
        def exercise(action, failing=False):
            (self.root / 'prod.src').write_text(str(old))
            (self.root / 'staging.src').write_text(str(self.src))
            stubs = '''
load_role() { PORT=1; PW_FILE=unused; ROLE=$1; SRC=$(cat "$PIWEB_HOME/$1.src"); }
listener_pid() { echo 123; }; http_code() { echo 200; }; self_guard() { :; }; do_stop() { :; }
do_start() { if [ "$FAIL" = 1 ] && [ "$SRC" != "$PIWEB_HOME/old" ]; then return 1; fi; echo HEALTHY; }
github_sync() { if [ "$1" = check ]; then echo pin; else echo "PUSH:$1:$3"; return 1; fi; }
'''
            proc = subprocess.run(['bash', '-c', script + stubs + 'do_swap ' + action], env=dict(os.environ, FAIL=str(int(failing))),
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=10)
            self.assertEqual(proc.returncode, int(failing), proc.stdout)
            return proc.stdout
        text = exercise('switch')
        self.assertLess(text.index('HEALTHY'), text.index('\nresume\n'))
        self.assertLess(text.index('\nresume\n'), text.index('PUSH:release:pin'))
        self.assertIn('PUSH:release:pin', exercise('switch --no-resume'))
        for text in [exercise('rollback'), exercise('switch', True)]:
            self.assertNotIn('PUSH:', text)
            self.assertNotIn('\nresume\n', text)


if __name__ == '__main__':
    unittest.main()

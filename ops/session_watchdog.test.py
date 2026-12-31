"""Offline outbox tests. No SSH, real session, API, login or credentials."""
import hashlib
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import session_watchdog as watchdog


class OutboxTests(unittest.TestCase):
    def setUp(self):
        alerts = patch.object(watchdog, 'notify')
        self.notify = alerts.start()
        self.addCleanup(alerts.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.config = dict(role='staging', session='fixture', source='/test', workspace='remote:ssh:example:22:dev:/work',
                           run='fixture', lanes={'A': [2], 'B': [3]}, timezone='UTC', daily_hour=9, stale_seconds=600)
        self.rows = {lane: dict(phase='train', ids=ids, status='running', started=time.time()-300,
                                active=ids[0], time=time.time(), last_step=10, verified_ckpt=10, completed=[])
                     for lane, ids in self.config['lanes'].items()}

    def tick(self, post):
        return watchdog.tick(self.folder, self.config, lambda _: {'lanes': self.rows, 'dashboard_time': time.time()}, post)

    def test_lost_response_busy_restart_same_batch_and_new_fault_not_lost(self):
        batches = []

        def simulate(role, sid, digest):
            self.assertEqual((role, sid), ('staging', 'fixture'))
            data = (self.folder/'pending.json').read_bytes()
            self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
            self.assertEqual((self.folder/'pending.json').stat().st_mode & 0o077, 0)
            batches.append(digest)
            if len(batches) == 1:
                self.assertEqual(len(json.loads(data)['events']), 2)
                raise TimeoutError('uncertain HTTP result')
            return [None, 'deferred', 'recorded', 'answered', 'review'][len(batches)-1]

        with self.assertRaises(TimeoutError):
            self.tick(simulate)
        self.rows['A']['status'] = 'stopped'
        self.assertEqual(self.tick(simulate), 'deferred')
        self.assertEqual(self.tick(simulate), 'recorded')
        self.assertEqual(self.tick(simulate), 'answered:first_checkpoint,first_checkpoint')
        self.assertEqual(self.tick(simulate), 'review:stopped')
        self.assertEqual(self.tick(simulate), 'quiet')
        self.assertEqual(len(set(batches[:4])), 1)
        self.assertNotEqual(batches[3], batches[4])
        state = json.loads((self.folder/'state.json').read_text())
        self.assertEqual([r['outcome'] for r in state['ack']], ['answered', 'review'])
        self.assertEqual(state['ack'][0]['attempts'], 4)
        self.assertFalse((self.folder/'pending.json').exists())

    def test_pause_and_config_drift_preserve_inflight(self):
        self.tick(lambda *_: 'deferred')
        before = (self.folder/'state.json').read_bytes()
        pause = self.folder/'PAUSED'
        pause.touch()
        self.assertEqual(self.tick(lambda *_: self.fail()), 'paused')
        pause.unlink()
        self.config['session'] = 'other'
        with self.assertRaises(ValueError):
            self.tick(lambda *_: self.fail())
        self.assertEqual((self.folder/'state.json').read_bytes(), before)

    def test_ssh_reader_strips_arbitrary_remote_text(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            (base/'A').mkdir()
            (base/'A/state.json').write_bytes(watchdog.encode(dict(self.rows['A'], stop_reason='untrusted', latest_log='untrusted')))
            (base/'progress.json').write_text('{"time_utc":"2026-01-01T00:00:00+00:00"}')
            with patch('builtins.print') as output:
                exec(watchdog.READER, {'settings': {'source': folder, 'lanes': ['A', 'B']}})
            self.assertNotIn('untrusted', output.call_args.args[0])
            result = json.loads(output.call_args.args[0])
            self.assertEqual(result['lanes']['A']['verified_ckpt'], 10)
            self.assertNotIn('B', result['lanes'])

    def test_recorded_timeout_and_queued_fault_call_for_attention_once(self):
        self.assertEqual(self.tick(lambda *_: 'recorded'), 'recorded')
        self.rows['A']['status'] = 'stopped'
        self.tick(lambda *_: 'deferred')
        self.assertEqual(self.notify.call_count, 1)
        with patch.object(watchdog.time, 'time', return_value=time.time()+601):
            self.rows['B']['time'] = time.time()
            self.tick(lambda *_: 'deferred')
            self.tick(lambda *_: 'deferred')
        self.assertEqual(self.notify.call_count, 2)

    def test_partial_audit_keeps_terminal_status(self):
        with tempfile.TemporaryDirectory() as folder:
            for lane in ('A', 'B'):
                p = Path(folder)/lane
                p.mkdir()
                row = dict(self.rows[lane], status='formal_complete', active=None, completed=[{'table': 2}, None])
                if lane == 'B':
                    del row['completed']
                    row['status'] = 'stopped'
                (p/'state.json').write_bytes(watchdog.encode(row))
            with patch('builtins.print') as output:
                exec(watchdog.READER, {'settings': {'source': folder, 'lanes': ['A', 'B']}})
            events = watchdog.evaluate(self.config, json.loads(output.call_args.args[0]), {}, time.time())
            self.assertEqual([e['kind'] for e in events], ['audit_missing', 'stopped'])

    def test_terminal_ack_quiets_observer(self):
        for r in self.rows.values():
            r.update(active=None, completed=[{'table': r['active'], 'verified_step': 500}], status='formal_complete')
        self.assertIn('all_complete', self.tick(lambda *_: 'answered'))
        self.assertEqual(watchdog.tick(self.folder, self.config, lambda _: self.fail(), lambda *_: self.fail()), 'complete')


if __name__ == '__main__':
    unittest.main()

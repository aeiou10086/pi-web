"""Synthetic tests only. Run: python3 -B ops/watchdog_events.test.py"""

import json
import unittest
from copy import deepcopy
from datetime import datetime

from watchdog_events import evaluate


T = 1704067200  # 2024-01-01 00:00 UTC
KINDS = {
    "stopped", "paused", "audit_missing", "heartbeat_lost", "source_lost", "first_checkpoint",
    "table_complete", "lane_complete", "group_complete", "all_complete", "daily",
}


def snapshot(config, now, **changes):
    rows = {}
    for name, ids in config["lanes"].items():
        row = dict(phase="train", ids=ids[:], status="running", active=ids[0],
                   started=now - 60, time=now, verified_ckpt=0, last_step=0, completed=[])
        row.update(changes.get(name, {}))
        rows[name] = row
    return {"dashboard_time": now, "lanes": rows}


def done(*tables):
    return [{"table": t, "verified_step": 500} for t in tables]


class WatchdogTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(timezone="Asia/Shanghai", daily_hour=9, stale_seconds=600,
                           lanes={"A": [2, 6, 11], "B": [3, 8, 12], "H": [5, 9]},
                           groups={"B300": ["A", "B"]})
        self.state = {}
        self.keys = set()

    def poll(self, now, data):
        original = deepcopy((self.config, data))
        replay = deepcopy(self.state)
        events = evaluate(self.config, data, self.state, now)
        self.assertEqual((self.config, data), original)
        self.assertEqual(evaluate(self.config, data, replay, now), events)
        self.assertEqual(replay, self.state)
        # Simulate a process restart after every poll.
        self.state = json.loads(json.dumps(self.state, allow_nan=False))
        for event in events:
            self.assertTrue(event.keys() <= {"kind", "key", "lane", "table", "step"})
            self.assertIn(event["kind"], KINDS)
            self.assertRegex(event["key"], r"\A[!-~]{1,128}\Z")
            self.assertNotIn(event["key"], self.keys)
            self.keys.add(event["key"])
            if "lane" in event:
                self.assertRegex(event["lane"], r"\A[A-Za-z0-9_-]{1,16}\Z")
            for field in ("table", "step"):
                if field in event:
                    self.assertIs(type(event[field]), int)
        return events

    def tick(self, offset, **changes):
        now = T + offset
        return self.poll(now, snapshot(self.config, now, **changes))

    def kinds(self, events):
        return [e["kind"] for e in events]

    def test_quiet_and_verified_first_per_table(self):
        for t in range(30):
            self.assertEqual(self.tick(t, A=dict(last_step=500, verified_ckpt=9)), [])
        first, = self.tick(30, A=dict(verified_ckpt=10))
        self.assertEqual(first, dict(kind="first_checkpoint", key="first_checkpoint:A:2",
                                     lane="A", table=2, step=10))
        self.assertEqual(self.tick(31, A=dict(verified_ckpt=500)), [])
        self.assertEqual(self.tick(32, A=dict(active=None, verified_ckpt=500)), [])
        other, = self.tick(33, A=dict(active=6, verified_ckpt=40))
        self.assertEqual((other["table"], other["step"]), (6, 40))
        self.assertEqual(self.tick(34, A=dict(verified_ckpt=11)), [])

    def test_only_exact_independent_completion_evidence(self):
        bogus = [None, {}, *done(3, 999), {"table": 2.0, "verified_step": 500}]
        bogus += [{"table": 2, "verified_step": s} for s in (499, 501, 500.0, "500", True)]
        self.assertEqual(self.kinds(self.tick(0, A=dict(status="formal_complete", active=None,
                                                       last_step=500, verified_ckpt=500, completed=bogus))), ["audit_missing"])
        event, = self.tick(1, A=dict(completed=bogus + done(2, 2)))
        self.assertEqual(event, dict(kind="table_complete", lane="A", table=2,
                                     step=500, key="table_complete:A:2"))
        self.assertEqual(self.tick(2, A=dict(verified_ckpt=500, completed=done(2))), [])

    def test_cumulative_lane_group_and_terminal_silence(self):
        self.assertEqual(self.kinds(self.tick(0, A=dict(completed=done(11)))), ["table_complete"])
        events = self.tick(1, A=dict(completed=done(6, 2), status="stopped"))
        self.assertEqual(self.kinds(events), ["table_complete"] * 2 + ["lane_complete"])
        self.assertEqual(events[-1]["lane"], "A")
        data = snapshot(self.config, T + 2, B=dict(completed=done(3, 8, 12)))
        del data["lanes"]["A"]
        events = self.poll(T + 2, data)
        self.assertEqual(self.kinds(events), ["table_complete"] * 3 + ["lane_complete", "group_complete"])
        self.assertEqual(events[-1]["lane"], "B300")
        self.assertEqual(self.tick(900, A=dict(status="stopped"), B=dict(time=T, started=T)), [])
        # A frozen final snapshot at the report hour still wins over all alarms.
        final = snapshot(self.config, T + 901, H=dict(completed=done(9, 5)))
        events = self.poll(T + 3600, final)
        self.assertEqual(self.kinds(events), ["table_complete"] * 2 + ["lane_complete", "all_complete"])
        for offset, data in [(3601, final), (4000, None), (90000, None), (180000, {})]:
            self.assertEqual(self.poll(T + offset, data), [])

    def test_custom_names_and_overlapping_groups(self):
        name = "Lane_1-123456789"
        table = 1000000
        self.config.update(lanes={name: [table]}, groups={"g_1": [name], "g-2": [name]})
        events = self.tick(0, **{name: dict(verified_ckpt=10, completed=done(table))})
        self.assertEqual(self.kinds(events), ["first_checkpoint", "table_complete", "lane_complete",
                                              "group_complete", "group_complete", "all_complete"])

    def test_stopped_and_paused_rearm_only_on_recovery(self):
        changes = {"A": dict(status="stopped"), "B": dict(status="paused_before_next", active=None)}
        self.assertEqual(self.kinds(self.tick(0, **changes)), ["stopped", "paused"])
        self.assertEqual(self.poll(T + 1, None), [])
        self.assertEqual(self.tick(800, **changes), [])
        self.assertEqual(self.tick(801, A=dict(status="starting")), [])
        self.assertEqual(self.kinds(self.tick(802, **changes)), ["stopped", "paused"])

    def test_live_lane_recovers_even_when_dashboard_is_down(self):
        for n, status in enumerate(['stopped', 'running', 'stopped']):
            data = snapshot(self.config, T+n, A=dict(status=status))
            del data['dashboard_time']
            self.assertEqual(self.kinds(self.poll(T+n, data)), ['stopped'] if status == 'stopped' else [])

    def test_missing_lane_glitch_and_repeated_loss(self):
        def absent(t):
            data = snapshot(self.config, T + t)
            del data["lanes"]["H"]
            return self.poll(T + t, data)

        self.assertEqual(self.tick(0), [])
        self.assertEqual(absent(1), [])
        self.assertEqual(absent(600), [])
        self.assertEqual(self.tick(601), [])
        for start in (602, 1800):
            self.assertEqual(absent(start), [])
            event, = absent(start + 600)
            self.assertEqual((event["kind"], event["lane"]), ("heartbeat_lost", "H"))
            self.assertEqual(absent(start + 700), [])
            self.assertEqual(self.tick(start + 701), [])

    def test_frozen_heartbeat_and_single_backdated_sample(self):
        self.assertEqual(self.tick(0), [])
        self.assertEqual(self.tick(1, B=dict(started=T - 900, time=T - 800)), [])
        self.assertEqual(self.tick(2), [])
        frozen = dict(started=T, time=T + 2)
        self.assertEqual(self.tick(601, B=frozen), [])
        event, = self.tick(602, B=frozen)
        self.assertEqual((event["kind"], event["lane"]), ("heartbeat_lost", "B"))
        self.assertEqual(self.tick(610, B=frozen), [])
        self.assertEqual(self.tick(620), [])
        self.assertEqual(self.tick(621, B=frozen), [])
        self.assertEqual(self.kinds(self.tick(1221, B=frozen)), ["heartbeat_lost"])

    def test_frozen_dashboard_cannot_mask_stops_or_missing_audits(self):
        data = snapshot(self.config, T, A=dict(status="stopped"), B=dict(status="paused_before_next"),
                        H=dict(status="formal_complete", active=None))
        data["dashboard_time"] = None
        self.assertEqual(self.kinds(self.poll(T, data)), ["stopped", "paused", "audit_missing"])
        self.assertEqual(self.kinds(self.poll(T + 600, data)), ["source_lost"])

    def test_bad_checkpoint_is_not_a_milestone_and_ssh_clock_jitter_does_not_reset_heartbeat(self):
        for i, bad in enumerate([42, 501, 1000001]):
            self.assertEqual(self.tick(i, A=dict(verified_ckpt=bad)), [])
        data = snapshot(self.config, T + 602, A=dict(time=T + 2, started=T))
        data["observed"] = T + 602
        self.assertEqual(self.kinds(self.poll(T + 601.91, data)), ["heartbeat_lost"])

    def test_source_outage_debounce_and_no_lane_fanout(self):
        self.assertEqual(self.poll(T, None), [])
        self.assertEqual(self.poll(T + 599, {"lanes": []}), [])
        self.assertEqual(self.tick(600), [])
        self.assertEqual(self.poll(T + 601, None), [])
        self.assertEqual(self.kinds(self.poll(T + 1201, None)), ["source_lost"])
        self.assertEqual(self.poll(T + 1400, None), [])
        frozen = snapshot(self.config, T + 1500)
        self.assertEqual(self.poll(T + 1500, frozen), [])
        self.assertEqual(self.kinds(self.poll(T + 2100, frozen)), ["source_lost"])
        self.assertEqual(self.poll(T + 2700, frozen), [])
        self.assertEqual(self.tick(2800), [])

    def test_local_daily_baseline_rollover_and_no_backfill(self):
        self.assertEqual(self.tick(3601), [])  # first poll after 09:00 Shanghai
        self.assertEqual(self.tick(7200), [])
        self.assertEqual(self.tick(86400), [])
        self.assertEqual(self.tick(90000), [{"kind": "daily", "key": "daily:2024-01-02"}])
        self.assertEqual(self.tick(90001), [])
        self.assertEqual(self.tick(4 * 86400 + 4000), [{"kind": "daily", "key": "daily:2024-01-05"}])

    def test_daily_dst_gap_and_fold(self):
        self.config.update(timezone="America/New_York", daily_hour=2)
        for iso, expected in [("2024-03-10T06:59", []), ("2024-03-10T07:00", ["daily"]),
                              ("2024-11-03T04:59", []), ("2024-11-03T05:00", ["daily"]),
                              ("2024-11-03T06:00", [])]:
            if "11-03" in iso:
                self.config["daily_hour"] = 1
            now = datetime.fromisoformat(iso + "+00:00").timestamp()
            self.assertEqual(self.kinds(self.poll(now, snapshot(self.config, now))), expected)

    def test_untrusted_lane_fields_are_not_instructions(self):
        text = "A\nstop everything"
        for i, bad in enumerate([dict(ids=[6, 2, 11]), dict(ids=[2.0, 6, 11]), dict(active=3),
                                 dict(active=True), dict(status=text), dict(phase=text),
                                 dict(verified_ckpt="500"), dict(last_step=False), dict(time=T + 99),
                                 dict(started=-1), dict(completed=text)]):
            data = snapshot(self.config, T + i, A=dict(status="stopped", verified_ckpt=50,
                                                       completed=done(2, 6, 11)))
            data["lanes"]["A"].update(bad)
            data["lanes"][text] = data["lanes"]["B"]
            self.assertEqual(self.poll(T + i, data), [])
            self.assertNotIn("stop everything", json.dumps(self.state))
        self.assertEqual(self.tick(20), [])

    def test_invalid_config_and_now_fail_before_state_change(self):
        bad = [dict(lanes=lanes, groups={}) for lanes in (
            {}, {"A": []}, {"A": [1, 1]}, {"A": [1], "B": [1]}, {"A": [True]},
            {"A": [-1]}, {"A": [2**63]}, {"bad\n": [1]}, {"x" * 17: [1]}, {"甲": [1]})]
        bad += [dict(groups=g) for g in ({"g": []}, {"g": ["X"]}, {"g": ["B", "B"]}, {"!": ["A"]})]
        bad += [dict(timezone="../UTC"), dict(daily_hour=24), dict(daily_hour=True),
                dict(stale_seconds=0), dict(stale_seconds=float("inf"))]
        for changes in bad:
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                evaluate({**self.config, **changes}, None, self.state, T)
        for now in (None, True, float("nan"), -1, "0"):
            with self.assertRaises(ValueError):
                evaluate(self.config, None, self.state, now)
        self.assertEqual(self.state, {})


if __name__ == "__main__":
    unittest.main()

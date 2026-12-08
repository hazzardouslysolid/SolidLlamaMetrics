"""Tests for the live-rate machinery added for the SolidLlamaMetrics-2 problems:

- parser.parse_slots(): /slots normalization (the only source that moves
  *during* prompt processing / generation).
- server.HistoryTracker: rolling window of throughput samples diffed from
  per-slot progress counters (survives page reloads, updates mid-turn).

No network access; HistoryTracker times are injected.
"""
import os
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import server  # noqa: E402  (import is side-effect free; main() is __main__-guarded)
from parser import llamacpp_parser as P  # noqa: E402


def slot(sid, processing, npp=None, nd=None):
    """Build a *parsed* slot dict (the shape parse_slots() emits)."""
    return {"id": sid, "processing": processing,
            "n_prompt_processed": npp, "n_decoded": nd}


class TestParseSlots(unittest.TestCase):
    def test_shapes(self):
        body = (
            '[{"id":0,"is_processing":true,"n_prompt_tokens_processed":15,'
            '"next_token":[{"n_decoded":6}]},'
            '{"id":1,"is_processing":false,"next_token":[]}]'
        )
        slots = P.parse_slots(body)
        self.assertEqual(len(slots), 2)
        self.assertTrue(slots[0]["processing"])
        self.assertEqual(slots[0]["n_prompt_processed"], 15)
        self.assertEqual(slots[0]["n_decoded"], 6)
        self.assertFalse(slots[1]["processing"])
        self.assertIsNone(slots[1]["n_decoded"])  # empty next_token -> None
        self.assertIsNone(slots[1]["n_prompt_processed"])  # missing field -> None

    def test_missing_id_falls_back_to_index(self):
        slots = P.parse_slots('[{"is_processing":true}]')
        self.assertEqual(slots[0]["id"], 0)

    def test_error_body_returns_empty(self):
        # routers answer {"error": ...} with 200-ish bodies; never raise
        self.assertEqual(P.parse_slots('{"error":{"message":"nope"}}'), [])
        self.assertEqual(P.parse_slots("not json at all"), [])

    def test_garbage_entries_skipped(self):
        slots = P.parse_slots('[{"id":0,"is_processing":true}, "junk", 42]')
        self.assertEqual(len(slots), 1)


class TestHistoryTracker(unittest.TestCase):
    def test_first_sample_has_no_rate(self):
        ht = server.HistoryTracker(window_s=60)
        p, g = ht.sample("k", [slot(0, True, npp=0, nd=0)], now=100.0)
        self.assertEqual((p, g), (0.0, 0.0))

    def test_prompt_rate_during_processing(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=0, nd=0)], now=100.0)
        p, g = ht.sample("k", [slot(0, True, npp=40, nd=0)], now=102.0)
        self.assertAlmostEqual(p, 20.0)
        self.assertAlmostEqual(g, 0.0)

    def test_gen_rate_during_generation(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=40, nd=0)], now=100.0)
        p, g = ht.sample("k", [slot(0, True, npp=40, nd=76)], now=104.0)
        self.assertAlmostEqual(p, 0.0)
        self.assertAlmostEqual(g, 19.0)

    def test_both_phases_in_one_interval(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=0, nd=0)], now=0.0)
        p, g = ht.sample("k", [slot(0, True, npp=100, nd=50)], now=5.0)
        self.assertAlmostEqual(p, 20.0)
        self.assertAlmostEqual(g, 10.0)

    def test_idle_slots_contribute_nothing(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=0, nd=0), slot(1, False, npp=999, nd=999)], now=0.0)
        p, g = ht.sample("k", [slot(0, True, npp=0, nd=0), slot(1, False, npp=999, nd=999)], now=2.0)
        self.assertEqual((p, g), (0.0, 0.0))

    def test_counter_reset_is_skipped(self):
        # a new request resets per-slot counters; a decrease must not yield
        # a negative rate
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=500, nd=200)], now=0.0)
        p, g = ht.sample("k", [slot(0, True, npp=10, nd=3)], now=2.0)
        self.assertEqual((p, g), (0.0, 0.0))

    def test_short_and_long_intervals_are_skipped(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("k", [slot(0, True, npp=0, nd=0)], now=0.0)
        # dt <= 0.05: too noisy to measure
        p, g = ht.sample("k", [slot(0, True, npp=100, nd=100)], now=0.01)
        self.assertEqual((p, g), (0.0, 0.0))
        # dt > MAX_SAMPLE_DT: we missed the activity window; diluted rate
        # would be misleading
        p, g = ht.sample("k", [slot(0, True, npp=1000, nd=1000)], now=100.0)
        self.assertEqual((p, g), (0.0, 0.0))

    def test_multiple_slots_sum(self):
        ht = server.HistoryTracker(window_s=60)
        slots_a = [slot(0, True, npp=0, nd=0), slot(1, True, npp=0, nd=0)]
        slots_b = [slot(0, True, npp=20, nd=10), slot(1, True, npp=30, nd=20)]
        ht.sample("k", slots_a, now=0.0)
        p, g = ht.sample("k", slots_b, now=2.0)
        self.assertAlmostEqual(p, 25.0)  # (20+30)/2
        self.assertAlmostEqual(g, 15.0)  # (10+20)/2

    def test_keys_are_isolated(self):
        ht = server.HistoryTracker(window_s=60)
        ht.sample("routerA|model1", [slot(0, True, npp=0, nd=0)], now=0.0)
        ht.sample("routerA|model2", [slot(0, True, npp=0, nd=0)], now=0.0)
        p1, _ = ht.sample("routerA|model1", [slot(0, True, npp=40, nd=0)], now=2.0)
        p2, _ = ht.sample("routerA|model2", [slot(0, True, npp=0, nd=0)], now=2.0)
        self.assertAlmostEqual(p1, 20.0)
        self.assertEqual(p2, 0.0)

    def test_history_window_prunes(self):
        ht = server.HistoryTracker(window_s=10)
        ht.sample("k", [], now=0.0)
        ht.sample("k", [], now=5.0)
        ht.sample("k", [], now=20.0)  # 0.0 and 5.0 are now outside the window
        hist = ht.history("k", now=20.0)
        self.assertEqual(len(hist), 1)
        self.assertEqual(hist[0]["t"], 20.0)

    def test_history_shape_and_order(self):
        ht = server.HistoryTracker(window_s=60)
        for i, t in enumerate((0.0, 1.0, 2.0)):
            ht.sample("k", [slot(0, True, npp=i * 10, nd=i * 5)], now=t)
        hist = ht.history("k", now=2.0)
        self.assertEqual(len(hist), 3)
        self.assertEqual([h["t"] for h in hist], [0.0, 1.0, 2.0])
        for h in hist:
            self.assertEqual(set(h), {"t", "prompt", "gen"})

    def test_history_empty_key(self):
        ht = server.HistoryTracker(window_s=60)
        self.assertEqual(ht.history("never-sampled"), [])

    def test_max_samples_cap(self):
        ht = server.HistoryTracker(window_s=100000, max_samples=5)
        for i in range(10):
            ht.sample("k", [], now=float(i))
        hist = ht.history("k", now=9.0)
        self.assertEqual(len(hist), 5)
        self.assertEqual(hist[0]["t"], 5.0)  # oldest pruned first


if __name__ == "__main__":
    unittest.main()
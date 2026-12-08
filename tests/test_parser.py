"""Tests for parser.llamacpp_parser against the sample captures."""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from parser import llamacpp_parser as P

SAMPLES = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "samples")


def sample(name):
    with open(os.path.join(SAMPLES, name)) as f:
        return f.read()


class TestPrometheus(unittest.TestCase):
    def test_loaded_metrics(self):
        samples, meta = P.parse_prometheus(sample("metrics-9931-loaded.txt"))
        names = {s["name"] for s in samples}
        self.assertIn("llamacpp:prompt_tokens_total", names)
        v = P.unlabelled_values(samples)
        self.assertEqual(v["llamacpp:prompt_tokens_total"], 56344)
        self.assertEqual(v["llamacpp:prompt_tokens_cached_total"], 252373)
        self.assertEqual(v["llamacpp:tokens_predicted_total"], 5646)
        self.assertEqual(v["llamacpp:requests_processing"], 1)
        # labelled samples survive
        per_pos = [s for s in samples if "position" in s["labels"]]
        self.assertEqual(len(per_pos), 2)
        self.assertEqual(per_pos[0]["labels"]["position"], "0")
        # help/type metadata captured
        self.assertIn("counter", meta["llamacpp:prompt_tokens_total"]["type"])

    def test_idle_metrics(self):
        samples, _ = P.parse_prometheus(sample("metrics-9932.txt"))
        v = P.unlabelled_values(samples)
        self.assertEqual(v["llamacpp:prompt_tokens_total"], 0)
        self.assertEqual(v["llamacpp:requests_processing"], 0)

    def test_full_capture_with_headers(self):
        samples, _ = P.parse_prometheus(sample("_full-9932.txt"))
        self.assertTrue(len(samples) > 10)

    def test_summarize(self):
        samples, _ = P.parse_prometheus(sample("metrics-9931-loaded.txt"))
        s = P.summarize_metrics(samples)
        self.assertEqual(s["prompt_tokens"], 56344)
        self.assertAlmostEqual(s["cache_hit_rate"], 252373 / (252373 + 56344), places=4)
        self.assertAlmostEqual(s["speculative"]["accept_rate"], 3127 / 5016, places=4)
        self.assertAlmostEqual(s["prompt_tps_avg"], 124.846, places=3)
        self.assertAlmostEqual(s["gen_tps_avg"], 6.58449, places=3)
        self.assertEqual(s["speculative"]["per_position"][0]["value"], 2034)

    def test_summarize_idle_no_div_by_zero(self):
        samples, _ = P.parse_prometheus(sample("metrics-9932.txt"))
        s = P.summarize_metrics(samples)
        self.assertIsNone(s["cache_hit_rate"])
        self.assertIsNone(s["speculative"]["accept_rate"])


class TestProps(unittest.TestCase):
    def test_single_server_props(self):
        props = P.parse_props(sample("props-9932.txt"))
        self.assertEqual(props["role"], "single")
        self.assertEqual(props["model_ftype"], "Q8_0")
        self.assertEqual(props["n_ctx"], 2048)
        self.assertEqual(props["total_slots"], 4)
        self.assertIn("EmbeddingGemma-300M", props["model_path"])
        self.assertAlmostEqual(props["params"]["temperature"], 0.8, places=5)

    def test_router_props(self):
        props = P.parse_props(sample("props-9931.txt"))
        self.assertEqual(props["role"], "router")
        self.assertEqual(props["max_instances"], 3)
        self.assertEqual(props["params"], {})


class TestModels(unittest.TestCase):
    def test_router_model_list(self):
        models = P.parse_models(sample("models-9931.txt"))
        self.assertEqual(len(models), 18)
        loaded = [m for m in models if m["status"] == "loaded"]
        self.assertEqual(len(loaded), 1)
        self.assertEqual(loaded[0]["id"], "Qwen4-35B-A3B-split")
        self.assertEqual(models[0]["context_length"], 262144)

    def test_single_server_models(self):
        models = P.parse_models(sample("models-9932.txt"))
        self.assertEqual(len(models), 1)
        self.assertIn("EmbeddingGemma", models[0]["id"])


class TestErrorsAndHealth(unittest.TestCase):
    def test_error_messages(self):
        self.assertIn("missing", P.parse_error(sample("errors-9931-no-model.txt")))
        self.assertIn("not found", P.parse_error(sample("errors-9931-unknown-model.txt")))

    def test_health(self):
        for f in ("health-9931.txt", "health-9932.txt"):
            h = P.parse_health(sample(f))
            self.assertEqual(h["status"], "ok")


if __name__ == "__main__":
    unittest.main()
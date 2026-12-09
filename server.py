#!/usr/bin/env python3
"""Dev server for the llama.cpp metrics GUI.

Serves the static GUI from web/ and a small JSON API that proxies + parses
the llama.cpp servers:

  GET /api/targets                       -> configured targets
  GET /api/overview?target=URL[&model=M] -> health + props + parsed metrics
                                            (+ model list for routers,
                                            + live rates & throughput history)
  GET /api/raw?target=URL&path=P[&model=M] -> raw upstream body (P allowlisted)

Live throughput: llama-server's Prometheus counters only move at phase
completion (prompt phase end / generation end), so prompt/gen tok/s derived
from them looks like isolated spikes. We instead diff the per-slot progress
counters from /slots between polls (n_prompt_tokens_processed, next_token
n_decoded) and keep a server-side rolling window (HISTORY_SECONDS) per
target+model, returned with every overview so charts survive page reloads.

Usage:
  python3 server.py [--port 8099] [--host 127.0.0.1]
                    [--target http://your-server:9931] ...
"""
import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from parser import llamacpp_parser as P

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT, "web")
RAW_PATH_ALLOWLIST = {"/metrics", "/props", "/health", "/models", "/slots"}
UPSTREAM_TIMEOUT = 6

# Rolling window of live throughput samples returned with every overview,
# so charts survive page reloads instead of starting empty (~5 min as requested).
HISTORY_SECONDS = 60
HISTORY_MAX_SAMPLES = 4000
# A slot-progress gap larger than this means we missed the activity window
# (e.g. upstream fetch failed); the diluted rate would be misleading.
MAX_SAMPLE_DT = 30.0


class HistoryTracker:
    """Rolling window of live throughput samples, keyed by target+model.

    llama-server's Prometheus counters only move at phase completion, so we
    instead diff the per-slot progress counters from /slots between polls:
    n_prompt_tokens_processed climbs during prompt processing and
    next_token[0].n_decoded climbs during generation (verified live against
    the router, 2026-12-08). Both reset per request, so decreases are
    treated as resets and skipped rather than producing negative rates.
    """

    def __init__(self, window_s=HISTORY_SECONDS, max_samples=HISTORY_MAX_SAMPLES):
        self._lock = threading.Lock()
        self._window = window_s
        self._max = max_samples
        self._samples = {}  # key -> deque of {"t", "prompt", "gen"}
        self._prev = {}     # key -> {slot_id: (t, n_prompt_processed, n_decoded)}

    def sample(self, key, slots, now=None):
        """Record one sample from a parse_slots() list.

        Returns (prompt_tps, gen_tps) measured over the interval since the
        previous sample of the same slot. `now` is injectable for tests.
        """
        now = time.time() if now is None else now
        prev = self._prev.get(key) or {}
        cur = {}
        p_tps = g_tps = 0.0
        for s in slots:
            sid = s["id"]
            npp, nd = s["n_prompt_processed"], s["n_decoded"]
            cur[sid] = (now, npp, nd)
            if not s["processing"]:
                continue
            p = prev.get(sid)
            if not p:
                continue
            pt, pnpp, pnd = p
            dt = now - pt
            if dt <= 0.05 or dt > MAX_SAMPLE_DT:
                continue
            if pnpp is not None and npp is not None and npp >= pnpp:
                p_tps += (npp - pnpp) / dt
            if pnd is not None and nd is not None and nd >= pnd:
                g_tps += (nd - pnd) / dt
        with self._lock:
            self._prev[key] = cur
            q = self._samples.setdefault(key, deque())
            q.append({"t": round(now, 3),
                      "prompt": round(p_tps, 2),
                      "gen": round(g_tps, 2)})
            cutoff = now - self._window
            while q and q[0]["t"] < cutoff:
                q.popleft()
            while len(q) > self._max:
                q.popleft()
        return p_tps, g_tps

    def history(self, key, now=None):
        """Samples within the rolling window, oldest first."""
        now = time.time() if now is None else now
        with self._lock:
            q = self._samples.get(key)
            if not q:
                return []
            cutoff = now - self._window
            return [s for s in q if s["t"] >= cutoff]


HISTORY = HistoryTracker()


def fetch(url, timeout=UPSTREAM_TIMEOUT):
    """Return (status_code, body_text). Raises on transport errors only."""
    req = urllib.request.Request(url, headers={"Accept": "*/*"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")


def target_name(url):
    p = urllib.parse.urlparse(url)
    return p.netloc or url


def attach_rates(out, key, slots_body):
    """Sample /slots (if fetched) and attach live rates + history to overview.

    out["rates"] is the most recent sample's per-phase tok/s; out["rates_fresh"]
    says whether it was measured by *this* poll (a stale sample after an
    upstream failure should not be shown as "live").
    """
    if slots_body is not None:
        try:
            HISTORY.sample(key, P.parse_slots(slots_body))
            out["rates_fresh"] = True
        except Exception:  # noqa: BLE001 - malformed slot payload; keep history as-is
            pass
    hist = HISTORY.history(key)
    out["history"] = hist
    last = hist[-1] if hist else None
    out["rates"] = {"prompt": last["prompt"] if last else None,
                    "gen": last["gen"] if last else None}


def build_all():
    """Pooled view: per-target props + models + per-loaded-model metrics/rates.

    For routers: fetch /props and /models once, then /metrics?model= and
    /slots?model= only for models with status=="loaded" (unloaded models
    hang and may trigger autoload). For single servers: /metrics + /slots.
    Returns {"targets": [{name, url, role, models: [{id, status, summary, rates}]}]}.
    """
    out = {"targets": []}
    for target in Handler.targets:
        entry = {"name": target_name(target), "url": target, "role": None, "models": []}
        out["targets"].append(entry)
        try:
            status, body = fetch(f"{target}/props")
            if status != 200:
                entry["error"] = P.parse_error(body) or f"HTTP {status}"
                continue
            props = P.parse_props(body)
            entry["role"] = props["role"]
        except Exception as e:  # noqa: BLE001
            entry["error"] = str(e)
            continue

        if entry["role"] == "router":
            try:
                status, body = fetch(f"{target}/models")
                if status == 200:
                    models = P.parse_models(body)
                else:
                    entry["error"] = P.parse_error(body) or f"HTTP {status}"
                    continue
            except Exception as e:  # noqa: BLE001
                entry["error"] = str(e)
                continue

            for m in models:
                m_entry = {"id": m["id"], "status": m.get("status"), "summary": None, "rates": None}
                entry["models"].append(m_entry)
                if m.get("status") != "loaded":
                    continue  # never request unloaded models (hangs + autoload risk)
                q = urllib.parse.quote(m["id"])
                try:
                    status, body = fetch(f"{target}/metrics?model={q}")
                    if status == 200:
                        samples, _ = P.parse_prometheus(body)
                        m_entry["summary"] = P.summarize_metrics(samples)
                except Exception:  # noqa: BLE001
                    pass
                slots_body = None
                try:
                    status, body = fetch(f"{target}/slots?model={q}")
                    if status == 200:
                        slots_body = body
                except Exception:  # noqa: BLE001
                    pass
                if slots_body is not None:
                    try:
                        p_tps, g_tps = HISTORY.sample(target + "|" + m["id"], P.parse_slots(slots_body))
                        m_entry["rates"] = {"prompt": p_tps, "gen": g_tps}
                    except Exception:  # noqa: BLE001
                        pass
        else:
            # single server
            try:
                status, body = fetch(f"{target}/metrics")
                if status == 200:
                    samples, _ = P.parse_prometheus(body)
                    m_entry = {"id": props.get("model_alias") or "single", "status": "loaded",
                               "summary": P.summarize_metrics(samples), "rates": None}
                    entry["models"].append(m_entry)
            except Exception as e:  # noqa: BLE001
                entry["error"] = str(e)
            slots_body = None
            try:
                status, body = fetch(f"{target}/slots")
                if status == 200:
                    slots_body = body
            except Exception:  # noqa: BLE001
                pass
            if slots_body is not None and entry["models"]:
                try:
                    p_tps, g_tps = HISTORY.sample(target + "|", P.parse_slots(slots_body))
                    entry["models"][0]["rates"] = {"prompt": p_tps, "gen": g_tps}
                except Exception:  # noqa: BLE001
                    pass
    return out


def build_overview(target, model=None):
    """Fetch + parse everything the GUI needs for one target in one call."""
    out = {"target": target, "name": target_name(target), "model": model,
           "role": None, "health": None, "props": None, "models": None,
           "metrics_summary": None, "metrics_samples": None,
           "rates": None, "rates_fresh": False, "history": [],
           "errors": {}}

    def err(slot, msg):
        out["errors"][slot] = msg

    # --- props (works on routers without ?model=) -------------------------
    try:
        status, body = fetch(f"{target}/props")
        if status == 200:
            out["props"] = P.parse_props(body)
            out["role"] = out["props"]["role"]
        else:
            err("props", P.parse_error(body) or f"HTTP {status}")
    except Exception as e:  # noqa: BLE001 - report any transport failure
        err("props", str(e))
        return out  # can't tell router vs single; give up cleanly

    # --- resolve effective model ------------------------------------------
    if out["role"] == "router":
        try:
            status, body = fetch(f"{target}/models")
            if status == 200:
                out["models"] = P.parse_models(body)
            else:
                err("models", P.parse_error(body) or f"HTTP {status}")
        except Exception as e:  # noqa: BLE001
            err("models", str(e))

        if not model and out["models"]:
            loaded = [m for m in out["models"] if m.get("status") == "loaded"]
            if loaded:
                model = loaded[0]["id"]
        out["model"] = model

        if model:
            # /props?model= and /metrics?model= HANG for unloaded models; the
            # /models list we already fetched tells us the status up front.
            entry = next((m for m in (out["models"] or []) if m.get("id") == model), None)
            if entry is None:
                msg = f"model {model!r} not found on this router"
                err("props", msg)
                err("metrics", msg)
                return out
            if entry.get("status") != "loaded":
                msg = f"model not loaded (status: {entry.get('status') or 'unknown'})"
                err("props", msg)
                err("metrics", msg)
                return out
            q = urllib.parse.quote(model)
            for slot, path in (("props", "/props"), ("metrics", "/metrics")):
                try:
                    status, body = fetch(f"{target}{path}?model={q}")
                    if status == 200:
                        if slot == "props":
                            out["props"] = P.parse_props(body)
                        else:
                            samples, _ = P.parse_prometheus(body)
                            out["metrics_samples"] = samples
                            out["metrics_summary"] = P.summarize_metrics(samples)
                    else:
                        err(slot, P.parse_error(body) or f"HTTP {status}")
                except Exception as e:  # noqa: BLE001
                    err(slot, str(e))
            # Live per-slot progress: the only source that moves *during*
            # prompt processing / generation (Prometheus counters don't).
            slots_body = None
            try:
                status, body = fetch(f"{target}/slots?model={q}")
                if status == 200:
                    slots_body = body
                else:
                    err("slots", P.parse_error(body) or f"HTTP {status}")
            except Exception as e:  # noqa: BLE001
                err("slots", str(e))
            attach_rates(out, target + "|" + model, slots_body)
        return out

    # --- single server ------------------------------------------------------
    try:
        status, body = fetch(f"{target}/metrics")
        if status == 200:
            samples, _ = P.parse_prometheus(body)
            out["metrics_samples"] = samples
            out["metrics_summary"] = P.summarize_metrics(samples)
        else:
            err("metrics", P.parse_error(body) or f"HTTP {status}")
    except Exception as e:  # noqa: BLE001
        err("metrics", str(e))

    slots_body = None
    try:
        status, body = fetch(f"{target}/slots")
        if status == 200:
            slots_body = body
        else:
            err("slots", P.parse_error(body) or f"HTTP {status}")
    except Exception as e:  # noqa: BLE001
        err("slots", str(e))
    attach_rates(out, target + "|", slots_body)
    return out


class Handler(SimpleHTTPRequestHandler):
    targets = []  # set in main()

    def log_message(self, format, *args):  # noqa: A002 - match base class
        sys.stderr.write("[gui] %s\n" % (format % args))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        qs = {k: v[0] for k, v in urllib.parse.parse_qs(parsed.query).items()}
        if parsed.path == "/api/targets":
            return self._json({"targets": [{"name": target_name(t), "url": t}
                                           for t in self.targets]})
        if parsed.path == "/api/all":
            return self._json(build_all())
        if parsed.path == "/api/overview":
            target = qs.get("target") or (self.targets[0] if self.targets else None)
            if not target:
                return self._json({"error": "no targets configured"}, 500)
            try:
                return self._json(build_overview(target, qs.get("model")))
            except Exception as e:  # noqa: BLE001
                return self._json({"error": str(e)}, 500)
        if parsed.path == "/api/raw":
            return self._raw(qs)
        return super().do_GET()

    def _raw(self, qs):
        target = qs.get("target") or (self.targets[0] if self.targets else None)
        path = qs.get("path", "")
        if not target or path not in RAW_PATH_ALLOWLIST:
            return self._json({"error": f"path must be one of {sorted(RAW_PATH_ALLOWLIST)}"}, 400)
        url = f"{target}{path}"
        if qs.get("model"):
            url += ("&" if "?" in url else "?") + "model=" + urllib.parse.quote(qs["model"])
        try:
            status, body = fetch(url)
        except Exception as e:  # noqa: BLE001
            return self._json({"error": str(e)}, 502)
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body.encode("utf-8"))

    def _json(self, obj, status=200):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8099)
    ap.add_argument("--target", action="append", default=None,
                    help="llama.cpp base URL, e.g. http://your-server:9931 (repeatable)")
    args = ap.parse_args()
    Handler.targets = args.target or [
        "http://your-server:9931",
        "http://your-server:9932",
    ]
    srv = ThreadingHTTPServer((args.host, args.port),
                              lambda *a, **k: Handler(*a, directory=WEB_DIR, **k))
    print(f"Solid-llama.cpp-Metrics GUI -> http://{args.host}:{args.port}")
    print("targets:", ", ".join(Handler.targets))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
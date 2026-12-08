#!/usr/bin/env python3
"""Dev server for the llama.cpp metrics GUI.

Serves the static GUI from web/ and a small JSON API that proxies + parses
the llama.cpp servers:

  GET /api/targets                       -> configured targets
  GET /api/overview?target=URL[&model=M] -> health + props + parsed metrics
                                            (+ model list for routers)
  GET /api/raw?target=URL&path=P[&model=M] -> raw upstream body (P allowlisted)

Usage:
  python3 server.py [--port 8099] [--host 127.0.0.1]
                    [--target http://mogus-nvidia:9931] ...
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from parser import llamacpp_parser as P

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT, "web")
RAW_PATH_ALLOWLIST = {"/metrics", "/props", "/health", "/models"}
UPSTREAM_TIMEOUT = 6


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


def build_overview(target, model=None):
    """Fetch + parse everything the GUI needs for one target in one call."""
    out = {"target": target, "name": target_name(target), "model": model,
           "role": None, "health": None, "props": None, "models": None,
           "metrics_summary": None, "metrics_samples": None,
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
                    help="llama.cpp base URL, e.g. http://mogus-nvidia:9931 (repeatable)")
    args = ap.parse_args()
    Handler.targets = args.target or [
        "http://mogus-nvidia:9931",
        "http://mogus-nvidia:9932",
    ]
    srv = ThreadingHTTPServer((args.host, args.port),
                              lambda *a, **k: Handler(*a, directory=WEB_DIR, **k))
    print(f"llamacppMetrics GUI -> http://{args.host}:{args.port}")
    print("targets:", ", ".join(Handler.targets))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
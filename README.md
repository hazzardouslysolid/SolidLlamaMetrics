# Solid-llama.cpp-Metrics

A small web GUI for monitoring [llama.cpp](https://github.com/ggml-org/llama.cpp)
servers: a Prometheus-metrics parser plus a dependency-free dev server.

- `parser/llamacpp_parser.py` — offline parser for llama.cpp server endpoints:
  `/metrics` (Prometheus text), `/props`, `/models`, `/health`, `/slots`. Also
  handles curl-style header captures.
- `server.py` — stdlib-only dev server (default `127.0.0.1:8099`): serves the
  static GUI from `web/` and a small JSON API that proxies + parses upstream
  llama.cpp servers. `/api/overview` also carries **live throughput**: rates
  diffed from `/slots` per-slot progress counters (they move *during* prompt
  processing / generation, unlike the Prometheus counters which only move at
  phase completion) plus a 5-minute rolling history so charts survive reloads.
- `web/` — static GUI (vanilla JS, no build step).
- `samples/` — recorded captures from real servers, used for offline parser
  testing.
- `tests/` — unit tests.

## Quickstart

```sh
python3 server.py --target http://localhost:9931
# open http://127.0.0.1:8099
```

`--target` is repeatable (one entry per llama.cpp server; if omitted, defaults
to placeholder targets — see `server.py`). `--host` / `--port` override the
bind address.

No dependencies — Python 3 standard library only.

## Tests

```sh
python3 -m unittest discover -s tests
```
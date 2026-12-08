"""Parsers for llama.cpp server endpoints: /metrics, /props, /models, /health.

Pure stdlib. Tolerates both live responses (bare JSON / Prometheus text) and
the curl-style captures in samples/ (HTTP headers + blank line + body).
"""
import json
import math
import re

_HEADER_SPLIT = re.compile(r"\r?\n\r?\n")

_SAMPLE_RE = re.compile(
    r'^(?P<name>[a-zA-Z_:][a-zA-Z0-9_:]*)'          # metric name (llamacpp:foo)
    r'(?:\{(?P<labels>[^}]*)\})?'                     # optional {label="v",...}
    r'\s+(?P<value>\S+)'                              # value (may be NaN/+Inf)
    r'(?:\s+(?P<ts>\S+))?\s*$'                        # optional timestamp
)
_LABEL_RE = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')


def strip_http_headers(text):
    """Remove curl -i style headers if present; return the bare body.

    Handles raw CRLF captures and text-mode reads (newlines normalized).
    """
    parts = _HEADER_SPLIT.split(text, 1)
    if len(parts) == 2 and parts[0].lstrip().startswith("HTTP/"):
        return parts[1]
    return text


def parse_json(text):
    """Parse a JSON body, tolerating embedded HTTP headers and error shapes."""
    return json.loads(strip_http_headers(text))


def parse_error(text):
    """Extract a human message from a llama.cpp error body, or None."""
    try:
        data = parse_json(text)
    except (ValueError, TypeError):
        return None
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, dict):
        return err.get("message") or json.dumps(err)
    if isinstance(err, str):
        return err
    return None


# ---------------------------------------------------------------- metrics

_META_RE = re.compile(r"^#\s+(HELP|TYPE)\s+(?P<name>\S+)\s*(?P<rest>.*)$")


def parse_prometheus(text):
    """Parse Prometheus text exposition format.

    Returns (samples, meta):
      samples: [{name, labels: {k: v}, value: float|None, help, type}]
      meta:    {name: {help, type}}
    """
    samples, meta = [], {}
    for line in strip_http_headers(text).splitlines():
        line = line.strip()
        if not line:
            continue
        mmeta = _META_RE.match(line)
        if mmeta:
            key = "help" if mmeta.group(1) == "HELP" else "type"
            meta.setdefault(mmeta.group("name"), {})[key] = mmeta.group("rest").strip()
        elif line.startswith("#"):
            continue
        else:
            m = _SAMPLE_RE.match(line)
            if not m:
                continue
            name = m.group("name")
            labels = dict(_LABEL_RE.findall(m.group("labels") or ""))
            raw = m.group("value")
            try:
                value = float(raw)
                if math.isnan(value) or math.isinf(value):
                    value = None
            except ValueError:
                value = None
            info = meta.get(name, {})
            samples.append({
                "name": name,
                "labels": labels,
                "value": value,
                "help": info.get("help", ""),
                "type": info.get("type", ""),
            })
    return samples, meta


def unlabelled_values(samples):
    """Flat {metric_name: value} for samples without labels."""
    out = {}
    for s in samples:
        if not s["labels"]:
            out[s["name"]] = s["value"]
    return out


def summarize_metrics(samples):
    """Distill the llamacpp:* metrics into GUI-friendly numbers + derived rates."""
    v = unlabelled_values(samples)

    def g(*names):
        for n in names:
            val = v.get(n)
            if val is not None:
                return val
        return 0.0

    prompt = g("llamacpp:prompt_tokens_total")
    cached = g("llamacpp:prompt_tokens_cached_total")
    prompt_secs = g("llamacpp:prompt_seconds_total")
    predicted = g("llamacpp:tokens_predicted_total")
    predicted_secs = g("llamacpp:tokens_predicted_seconds_total")
    draft = g("llamacpp:spec_decode_num_draft_tokens_total")
    accepted = g("llamacpp:spec_decode_num_accepted_tokens_total")

    per_pos = sorted(
        ({"position": s["labels"].get("position", "?"), "value": s["value"]}
         for s in samples
         if s["name"].endswith("spec_decode_num_accepted_tokens_per_pos_total")),
        key=lambda p: str(p["position"]),
    )

    total_prompt = prompt + cached
    return {
        "prompt_tokens": prompt,
        "cached_tokens": cached,
        "cache_hit_rate": (cached / total_prompt) if total_prompt > 0 else None,
        "predicted_tokens": predicted,
        "decode_calls": g("llamacpp:n_decode_total"),
        "max_seq_len": g("llamacpp:n_tokens_max"),
        "prompt_tps_avg": v.get("llamacpp:prompt_tokens_seconds"),
        "gen_tps_avg": v.get("llamacpp:predicted_tokens_seconds"),
        "prompt_tps_lifetime": (prompt / prompt_secs) if prompt_secs > 0 else None,
        "gen_tps_lifetime": (predicted / predicted_secs) if predicted_secs > 0 else None,
        "requests_processing": g("llamacpp:requests_processing"),
        "requests_deferred": g("llamacpp:requests_deferred"),
        "busy_slots_avg": g("llamacpp:n_busy_slots_per_decode"),
        "speculative": {
            "draft_tokens": draft,
            "accepted_tokens": accepted,
            "drafts": g("llamacpp:spec_decode_num_drafts_total"),
            "accept_rate": (accepted / draft) if draft > 0 else None,
            "per_position": per_pos,
        },
    }


def parse_slots(text):
    """Normalize /slots into a list of slot dicts.

    The Prometheus counters only move at phase completion, but /slots carries
    per-slot progress *during* a request: n_prompt_tokens_processed climbs
    through prompt processing and next_token[0].n_decoded climbs through
    generation (field shapes verified live against the router, 2026-12-08).

    Returns [{"id", "processing", "n_prompt_processed", "n_decoded"}];
    n_decoded is None when the slot has no next_token state yet.
    Malformed / error bodies degrade to [] rather than raising.
    """
    try:
        data = parse_json(text)
    except (ValueError, TypeError):  # json.JSONDecodeError is a ValueError
        return []
    if not isinstance(data, list):
        return []
    out = []
    for i, s in enumerate(data):
        if not isinstance(s, dict):
            continue
        nt = s.get("next_token")
        n_decoded = None
        if isinstance(nt, list) and nt and isinstance(nt[0], dict):
            n_decoded = nt[0].get("n_decoded")
        out.append({
            "id": s.get("id", i),
            "processing": bool(s.get("is_processing")),
            "n_prompt_processed": s.get("n_prompt_tokens_processed"),
            "n_decoded": n_decoded,
        })
    return out


# ---------------------------------------------------------------- props / models / health

def parse_props(text):
    """Normalize /props into a stable dict (works for single + router roles)."""
    data = parse_json(text)
    dgs = data.get("default_generation_settings") or {}
    return {
        "role": data.get("role", "single"),
        "model_path": data.get("model_path"),
        "model_alias": data.get("model_alias"),
        "model_ftype": data.get("model_ftype"),
        "n_ctx": dgs.get("n_ctx"),
        "total_slots": data.get("total_slots"),
        "build_info": data.get("build_info"),
        "is_sleeping": data.get("is_sleeping"),
        "max_instances": data.get("max_instances"),
        "models_autoload": data.get("models_autoload"),
        "modalities": data.get("modalities"),
        "params": dgs.get("params") or {},
    }


def parse_models(text):
    """Normalize /models (both `data` and `models` shapes) into a list."""
    data = parse_json(text)
    entries = data.get("data") or data.get("models") or []
    out = []
    for e in entries:
        status = e.get("status")
        if isinstance(status, dict):
            status = status.get("value")
        out.append({
            "id": e.get("id") or e.get("name"),
            "status": status,
            "context_length": e.get("context_length"),
            "source": e.get("source"),
            "can_remove": e.get("can_remove"),
        })
    return out


def parse_health(text):
    """Return {"status": ...} or None on failure."""
    try:
        data = parse_json(text)
    except (ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None
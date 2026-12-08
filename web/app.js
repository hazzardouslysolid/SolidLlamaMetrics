"use strict";

const state = {
  targets: [],
  target: null,
  model: null,          // null => let the server auto-pick the loaded model
  resolvedModel: null,  // model the server auto-picked (for raw fetches)
  models: null,         // last overview's model list (status per model)
  timer: null,
  pollMs: 3000,
  lastCounters: null,   // {t, prompt, predicted, key} for recent-rate deltas
  hist: { gen: [], prompt: [], proc: [] },
  rawLoaded: false,
  polling: false,
};

const $ = (sel) => document.querySelector(sel);
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// ---------- formatting ----------
const fmtInt = (x) => (x == null ? "—" : Math.round(x).toLocaleString("en-US"));
const fmtF = (x, d = 1) => (x == null ? "—" : Number(x).toFixed(d));
const fmtPct = (x) => (x == null ? "—" : (x * 100).toFixed(1) + "%");

// ---------- boot ----------
async function init() {
  try {
    const r = await fetch("/api/targets");
    const d = await r.json();
    state.targets = d.targets || [];
  } catch (e) {
    setConn(false, "no server");
    showBanner("Cannot reach the metrics GUI API: " + e.message, true);
    return;
  }
  const bar = $("#targets");
  for (const t of state.targets) {
    const b = el("button", "target-btn", t.name);
    b.dataset.url = t.url;
    b.onclick = () => selectTarget(t.url);
    bar.appendChild(b);
  }
  if (state.targets.length) selectTarget(state.targets[0].url);
  else showBanner("No targets configured.", true);
}

function selectTarget(url) {
  state.target = url;
  state.model = null;
  state.resolvedModel = null;
  state.models = null;
  state.lastCounters = null;
  state.hist = { gen: [], prompt: [], proc: [] };
  state.rawLoaded = false;
  $("#raw").textContent = "loading…";
  document.querySelectorAll(".target-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.url === url));
  poll();
  clearInterval(state.timer);
  state.timer = setInterval(poll, state.pollMs);
}

// ---------- polling ----------
async function poll() {
  if (!state.target || state.polling) return;  // one poll in flight; no overlap/out-of-order renders
  state.polling = true;
  const qs = new URLSearchParams({ target: state.target });
  if (state.model) qs.set("model", state.model);
  let ov;
  try {
    const r = await fetch("/api/overview?" + qs.toString());
    ov = await r.json();
    if (ov.error) throw new Error(ov.error);
  } catch (e) {
    setConn(false, "unreachable");
    showBanner("Failed to load overview for " + state.target + ": " + e.message, false);
    state.polling = false;
    return;
  }
  setConn(true, "updated " + new Date().toLocaleTimeString());
  hideBanner();
  state.resolvedModel = ov.model || null;  // remember what the server picked
  state.models = ov.models || null;        // remember status per model
  render(ov);
  state.polling = false;
}

function setConn(ok, text) {
  const c = $("#conn");
  c.classList.toggle("ok", !!ok);
  c.classList.toggle("bad", !ok);
  $("#conn-text").textContent = text || "";
}

function showBanner(msg, warn) {
  const b = $("#banner");
  b.textContent = msg;
  b.classList.toggle("warn", !!warn);
  b.classList.remove("hidden");
}
function hideBanner() { $("#banner").classList.add("hidden"); }

// ---------- derived per-poll values ----------
function recentRates(ov) {
  const s = ov.metrics_summary;
  const key = state.target + "|" + (ov.model || "");
  const now = Date.now();
  let promptRate = null, genRate = null;
  const lc = state.lastCounters;
  if (s && lc && lc.key === key) {
    const dt = (now - lc.t) / 1000;
    if (dt > 0.5) {
      const dp = s.prompt_tokens - lc.prompt;
      const dg = s.predicted_tokens - lc.predicted;
      if (dp >= 0 && dg >= 0) {  // ignore counter resets (model reload)
        promptRate = dp / dt;
        genRate = dg / dt;
      }
    }
  }
  if (s) state.lastCounters = { t: now, prompt: s.prompt_tokens, predicted: s.predicted_tokens, key };
  return { promptRate, genRate };
}

function pushHistory(ov) {
  const s = ov.metrics_summary;
  if (!s) return;
  const h = state.hist;
  h.gen.push(s.gen_tps_avg || 0);
  h.prompt.push(s.prompt_tps_avg || 0);
  h.proc.push(s.requests_processing || 0);
  for (const k of Object.keys(h)) if (h[k].length > 60) h[k].shift();
}

function sparkline(values, color, w = 190, h = 30) {
  if (values.length < 2) return "";
  const max = Math.max(...values, 1e-9);
  const pts = values
    .map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`)
    .join(" ");
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5"/></svg>`;
}

// ---------- rendering ----------
function card(title, value, sub, extraHtml, valueCls) {
  const c = el("div", "card");
  c.appendChild(el("div", "card-title", title));
  c.appendChild(el("div", "card-value" + (valueCls ? " " + valueCls : ""), value));
  if (sub) c.appendChild(el("div", "card-sub", sub));
  if (extraHtml) c.insertAdjacentHTML("beforeend", extraHtml);
  return c;
}

function render(ov) {
  const props = ov.props || {};
  const s = ov.metrics_summary;
  const rates = recentRates(ov);
  pushHistory(ov);

  // partial-failure warnings
  const errs = Object.entries(ov.errors || {}).filter(([, m]) => m);
  if (errs.length) showBanner("Partial data: " + errs.map(([k, m]) => `${k}: ${m}`).join(" · "), true);

  renderModelBar(ov);
  renderStatus(ov);

  const cards = $("#cards");
  cards.innerHTML = "";
  if (!s) {
    if (ov.role === "router" && !ov.model) {
      cards.appendChild(card("No model loaded", "—", "Select a model below or wait for autoload."));
    } else if (ov.model) {
      cards.appendChild(card("No metrics", ov.model,
        "model not loaded — pick a loaded model in the bar above."));
    } else {
      cards.appendChild(card("No metrics", "—", "see the warning above."));
    }
  } else {
    cards.appendChild(card("Prompt tokens", fmtInt(s.prompt_tokens),
      rates.promptRate != null ? fmtF(rates.promptRate, 1) + " tok/s recent" : null));
    cards.appendChild(card("Cache hit", fmtPct(s.cache_hit_rate),
      fmtInt(s.cached_tokens) + " cached tokens"));
    cards.appendChild(card("Generated tokens", fmtInt(s.predicted_tokens),
      rates.genRate != null ? fmtF(rates.genRate, 1) + " tok/s recent" : null));
    cards.appendChild(card("Prompt speed", fmtF(s.prompt_tps_avg, 1) + " t/s",
      "lifetime avg " + fmtF(s.prompt_tps_lifetime, 1) + " t/s",
      sparkline(state.hist.prompt, "var(--accent)")));
    cards.appendChild(card("Generation speed", fmtF(s.gen_tps_avg, 1) + " t/s",
      "lifetime avg " + fmtF(s.gen_tps_lifetime, 1) + " t/s",
      sparkline(state.hist.gen, "var(--green)")));
    cards.appendChild(card("Active requests", fmtInt(s.requests_processing),
      fmtInt(s.requests_deferred) + " deferred · " + fmtF(s.busy_slots_avg, 2) + " busy slots/decode",
      null, s.requests_processing > 0 ? "hot" : null));
    cards.appendChild(card("Max sequence", fmtInt(s.max_seq_len),
      fmtInt(s.decode_calls) + " decode calls"));
    if (s.speculative && s.speculative.draft_tokens > 0) {
      cards.appendChild(card("Speculative accept", fmtPct(s.speculative.accept_rate),
        fmtInt(s.speculative.accepted_tokens) + "/" + fmtInt(s.speculative.draft_tokens) +
        " tokens · " + fmtInt(s.speculative.drafts) + " drafts"));
    }
  }

  renderSpec(ov);
  renderParams(props);
  renderModels(ov);

  $("#foot").textContent =
    `polling ${state.pollMs / 1000}s · target ${ov.name}` + (ov.model ? ` · model ${ov.model}` : "");
}

function renderModelBar(ov) {
  const bar = $("#modelbar");
  bar.innerHTML = "";
  if (ov.role !== "router" || !ov.models || !ov.models.length) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  for (const m of ov.models) {
    const chip = el("button", "chip" + (ov.model === m.id ? " selected" : ""));
    chip.appendChild(el("span", "dot " + (m.status || "unloaded")));
    chip.appendChild(document.createTextNode(m.id));
    chip.title = "status: " + (m.status || "?") + (m.context_length ? " · ctx " + fmtInt(m.context_length) : "");
    chip.onclick = () => { state.model = m.id; state.rawLoaded = false; poll(); };
    bar.appendChild(chip);
  }
}

function renderStatus(ov) {
  const st = $("#status");
  st.innerHTML = "";
  const props = ov.props || {};
  if (ov.role) st.appendChild(el("span", "role", ov.role));
  const model = ov.model || props.model_alias || props.model_path;
  if (model && model !== "none") {
    const m = el("span");
    m.append("model ", Object.assign(el("b"), { textContent: model }));
    st.appendChild(m);
  }
  if (props.model_ftype) st.appendChild(el("span", null, props.model_ftype));
  if (props.n_ctx) st.appendChild(el("span", null, "ctx " + fmtInt(props.n_ctx)));
  if (props.total_slots) st.appendChild(el("span", null, props.total_slots + " slots"));
  if (props.max_instances) st.appendChild(el("span", null, "max " + props.max_instances + " instances"));
  if (props.build_info) st.appendChild(el("span", null, "build " + props.build_info));
  if (props.is_sleeping) st.appendChild(el("span", null, "sleeping"));
}

function renderSpec(ov) {
  const box = $("#spec");
  box.innerHTML = "";
  const sp = ov.metrics_summary && ov.metrics_summary.speculative;
  if (!sp || !sp.per_position || !sp.per_position.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const inner = el("section", "inner");
  inner.appendChild(el("div", "card-title", "Speculative decoding — accepted tokens per draft position"));
  const maxV = Math.max(...sp.per_position.map((p) => p.value || 0), 1);
  for (const p of sp.per_position) {
    const row = el("div", "posbar");
    row.appendChild(el("span", "lbl", "pos " + p.position));
    const track = el("div", "track");
    const fill = el("div", "fill");
    fill.style.width = Math.round(((p.value || 0) / maxV) * 100) + "%";
    track.appendChild(fill);
    row.appendChild(track);
    row.appendChild(el("span", "val", fmtInt(p.value)));
    inner.appendChild(row);
  }
  box.appendChild(inner);
}

function renderParams(props) {
  const box = $("#paramsbox");
  const grid = $("#params");
  grid.innerHTML = "";
  const params = props.params || {};
  const keys = Object.keys(params).filter((k) => params[k] !== null && params[k] !== undefined);
  if (!keys.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  keys.sort();
  for (const k of keys) {
    const row = el("div", "row");
    row.appendChild(el("span", "k", k));
    let v = params[k];
    if (Array.isArray(v)) v = v.length ? v.join(", ") : "[]";
    else if (typeof v === "boolean") v = String(v);
    else if (typeof v === "number") v = Number.isInteger(v) ? fmtInt(v) : fmtF(v, 3);
    row.appendChild(el("span", null, String(v)));
    grid.appendChild(row);
  }
}

function renderModels(ov) {
  const box = $("#modelsbox");
  const div = $("#models");
  div.innerHTML = "";
  if (ov.role !== "router" || !ov.models || !ov.models.length) {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  const tbl = el("table", "tbl");
  const thead = el("thead");
  const hr = el("tr");
  for (const h of ["model", "status", "context", "source"]) hr.appendChild(el("th", null, h));
  thead.appendChild(hr);
  tbl.appendChild(thead);
  const tbody = el("tbody");
  for (const m of ov.models) {
    const tr = el("tr");
    const td0 = el("td");
    td0.textContent = m.id;
    if (ov.model === m.id) td0.style.color = "var(--accent)";
    tr.appendChild(td0);
    const td1 = el("td");
    td1.appendChild(el("span", "badge " + (m.status || "unloaded"), m.status || "?"));
    tr.appendChild(td1);
    tr.appendChild(el("td", null, m.context_length ? fmtInt(m.context_length) : "—"));
    tr.appendChild(el("td", null, m.source || "—"));
    tbody.appendChild(tr);
  }
  tbl.appendChild(tbody);
  div.appendChild(tbl);
}

// lazy raw fetch when the details box is first opened
$("#rawbox").addEventListener("toggle", async () => {
  const box = $("#rawbox");
  if (!box.open || state.rawLoaded || !state.target) return;
  const qs = new URLSearchParams({ target: state.target, path: "/metrics" });
  const model = state.model || state.resolvedModel;  // explicit pick, else auto-picked
  if (model) {
    // Never ask a router for ?model=<unloaded>: the request hangs and may even
    // trigger an autoload attempt. The last overview carries each model's status.
    const m = (state.models || []).find((x) => x.id === model);
    if (m && m.status && m.status !== "loaded") {
      $("#raw").textContent = "no raw metrics: model '" + model + "' is not loaded.";
      return;
    }
    qs.set("model", model);
  }
  try {
    const r = await fetch("/api/raw?" + qs.toString());
    $("#raw").textContent = await r.text();
    state.rawLoaded = true;
  } catch (e) {
    $("#raw").textContent = "error: " + e.message;
  }
});

init();
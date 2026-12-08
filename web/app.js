"use strict";

const state = {
  targets: [],
  target: null,
  model: null,          // null => let the server auto-pick the loaded model
  resolvedModel: null,  // model the server auto-picked (for raw fetches)
  models: null,         // last overview's model list (status per model)
  timer: null,
  pollMs: 3000,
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
  lastOverview = ov;                       // for re-renders (e.g. price edits)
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

// ---------- chart ----------
// Throughput history comes from the server (ov.history: [{t, prompt, gen}]),
// built by diffing /slots progress counters — it survives page reloads and
// updates *during* generation, unlike the Prometheus gauges.
function dualChart(hist, w = 400, h = 44) {
  if (!hist || hist.length < 2) return "";
  const t0 = hist[0].t, tN = hist[hist.length - 1].t;
  const span = Math.max(tN - t0, 1e-9);
  const max = Math.max(...hist.map((d) => Math.max(d.prompt || 0, d.gen || 0)), 1e-9);
  const x = (t) => (((t - t0) / span) * w).toFixed(1);
  const y = (v) => (h - 2 - (v / max) * (h - 4)).toFixed(1);
  const line = (key) =>
    hist.map((d) => `${x(d.t)},${y(d[key] || 0)}`).join(" ");
  const ve = ' vector-effect="non-scaling-stroke"';
  return `<svg class="spark dual" width="100%" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<polyline points="${line("prompt")}" fill="none" stroke="var(--accent)" stroke-width="1.5"${ve}/>` +
    `<polyline points="${line("gen")}" fill="none" stroke="var(--green)" stroke-width="1.5"${ve}/></svg>` +
    `<div class="legend"><span><i style="background:var(--accent)"></i>prompt</span>` +
    `<span><i style="background:var(--green)"></i>generation</span></div>`;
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

// Cloud pricing for the savings estimate ($ per 1M tokens). Editable via
// the panel; stored in localStorage. Defaults are rough mid-2026 list prices
// for a comparable hosted model — tune to whatever you'd actually use.
const PRICE_KEY = "***";
const DEFAULT_PRICES = { in: 3.0, out: 15.0 };
function getPrices() {
  try {
    const p = JSON.parse(localStorage.getItem(PRICE_KEY) || "null");
    if (p && typeof p.in === "number" && typeof p.out === "number") return p;
  } catch (e) { /* ignore */ }
  return { ...DEFAULT_PRICES };
}
function setPrices(p) {
  localStorage.setItem(PRICE_KEY, JSON.stringify(p));
}

function render(ov) {
  const props = ov.props || {};
  const s = ov.metrics_summary;
  const rates = ov.rates || {};
  const live = ov.rates_fresh;  // rates measured by this poll, not stale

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
        "model not loaded — no data until it is (wait for autoload or pick a loaded model above)."));
    } else {
      cards.appendChild(card("No metrics", "—", "see the warning above."));
    }
  } else {
    cards.appendChild(card("Prompt tokens", fmtInt(s.prompt_tokens),
      live && rates.prompt ? fmtF(rates.prompt, 1) + " tok/s now" : null));
    cards.appendChild(card("Cache hit", fmtPct(s.cache_hit_rate),
      fmtInt(s.cached_tokens) + " cached tokens"));
    cards.appendChild(card("Generated tokens", fmtInt(s.predicted_tokens),
      live && rates.gen ? fmtF(rates.gen, 1) + " tok/s now" : null));

    // Combined throughput card: prompt + generation on one time axis,
    // live rates from /slots diffs (updates *during* a turn), server-side
    // 5-min history (survives reload).
    const speedCard = el("div", "card");
    speedCard.appendChild(el("div", "card-title", "Prompt / generation speed"));
    const nowLine = live && (rates.prompt || rates.gen)
      ? `${fmtF(rates.prompt, 1)} t/s prompt · ${fmtF(rates.gen, 1)} t/s gen`
      : "idle — no activity in the last poll";
    speedCard.appendChild(el("div", "card-value small", nowLine));
    speedCard.appendChild(el("div", "card-sub",
      "lifetime " + fmtF(s.prompt_tps_lifetime, 1) + " / " + fmtF(s.gen_tps_lifetime, 1) + " t/s"));
    const chartHtml = dualChart(ov.history);
    if (chartHtml) speedCard.insertAdjacentHTML("beforeend", chartHtml);
    else speedCard.appendChild(el("div", "card-sub", "chart appears after the first second of traffic"));
    cards.appendChild(speedCard);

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
    cards.appendChild(renderSavings(ov));
  }

  renderSpec(ov);
  renderParams(props);
  renderModels(ov);

  $("#foot").textContent =
    `polling ${state.pollMs / 1000}s · target ${ov.name}` + (ov.model ? ` · model ${ov.model}` : "");
}

// "What would this have cost on a cloud API?" — uses lifetime token counts
// from the target's metrics; prices editable and persisted locally.
function renderSavings(ov) {
  const s = ov.metrics_summary;
  const prices = getPrices();
  const inTok = (s.prompt_tokens || 0) + (s.cached_tokens || 0);
  const outTok = s.predicted_tokens || 0;
  const costIn = (inTok / 1e6) * prices.in;
  const costOut = (outTok / 1e6) * prices.out;
  const total = costIn + costOut;

  const c = el("div", "card");
  c.appendChild(el("div", "card-title", "Cloud-equivalent cost"));
  c.appendChild(el("div", "card-value", "$" + total.toFixed(2)));
  c.appendChild(el("div", "card-sub",
    fmtInt(inTok) + " in + " + fmtInt(outTok) + " out tokens, lifetime"));

  const form = el("div", "priceform");
  for (const [key, label] of [["in", "$/1M in"], ["out", "$/1M out"]]) {
    const lab = el("label", "pricelabel", label);
    const inp = el("input", "priceinput");
    inp.type = "number"; inp.min = "0"; inp.step = "0.01"; inp.value = prices[key];
    inp.onchange = () => {
      const v = parseFloat(inp.value);
      if (isFinite(v) && v >= 0) { setPrices({ ...getPrices(), [key]: v }); render(lastOverview); }
      else inp.value = getPrices()[key];
    };
    lab.appendChild(inp);
    form.appendChild(lab);
  }
  c.appendChild(form);
  c.appendChild(el("div", "card-sub", "estimate only — your local cost is electricity + hardware"));
  return c;
}

let lastOverview = null;

function renderModelBar(ov) {
  const bar = $("#modelbar");
  bar.innerHTML = "";
  if (ov.role !== "router" || !ov.models || !ov.models.length) {
    bar.classList.add("hidden");
    return;
  }
  // Only loaded models get a chip — the full registered list (with status)
  // is already in the panel below. Keep the currently-selected model's chip
  // even if it just unloaded, so the selection never silently vanishes.
  const chips = ov.models.filter((m) => m.status === "loaded");
  const sel = ov.models.find((m) => m.id === ov.model);
  if (sel && sel.status !== "loaded" && !chips.some((m) => m.id === sel.id)) chips.push(sel);
  if (!chips.length) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  for (const m of chips) {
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
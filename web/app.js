"use strict";

const state = {
  targets: [],
  target: null,
  model: null,          // null => let the server auto-pick the loaded model
  resolvedModel: null,  // model the server auto-picked (for raw fetches)
  models: null,         // last overview's model list (status per model)
  timer: null,
  pollMs: 250,
  rawLoaded: false,
  polling: false,
  view: "pooled",       // "pooled" | "detail"
  pooledData: null,
  pooledPolling: false,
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

// ---------- animated numbers ----------
// Metric values interpolate from the previously displayed number to the new
// one (ease-out) instead of snapping on every poll — the dashboard feels
// alive between updates. The shown-value state lives in a Map keyed by a
// stable name, so it survives the full card rebuild render() does each poll.
// Reduced-motion users get instant updates.
const TWEEN_MS = 500;
const MOTION_MQ = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
const reducedMotion = () => !!(MOTION_MQ && MOTION_MQ.matches);
const animState = new Map();    // key -> { shown, tw } — shown = value on screen now
const activeTweens = new Set();
let tweenRaf = null;


function tweenStep(now) {
  tweenRaf = null;
  for (const tw of [...activeTweens]) {
    const p = Math.min((now - tw.start) / TWEEN_MS, 1);
    tw.st.shown = tw.from + (tw.to - tw.from) * p;   // linear, was easeOutCubic(p)
    tw.el.textContent = tw.fmt(tw.st.shown);
    if (p >= 1) {
      tw.st.shown = tw.to;
      tw.el.textContent = tw.fmt(tw.to);
      activeTweens.delete(tw);
      if (tw.st.tw === tw) tw.st.tw = null;
    }
  }
  if (activeTweens.size) tweenRaf = requestAnimationFrame(tweenStep);
}

// A <span> showing `value`, tweening from the last shown value for `key`.
// First sighting, null/non-finite values, and reduced motion snap instead.
function numSpan(key, value, fmt, cls) {
  const span = el("span", cls);
  let st = animState.get(key);
  if (!st) { st = { shown: null, tw: null }; animState.set(key, st); }
  if (st.tw) { activeTweens.delete(st.tw); st.tw = null; }  // superseded by this render
  const ok = typeof value === "number" && isFinite(value);
  if (!ok || st.shown == null || reducedMotion() || st.shown === value) {
    st.shown = ok ? value : null;
    span.textContent = fmt(value);
    return span;
  }
  const tw = { el: span, st, from: st.shown, to: value, fmt, start: performance.now() };
  st.tw = tw;
  activeTweens.add(tw);
  span.textContent = fmt(st.shown);  // start where the last tween left off
  if (!tweenRaf) tweenRaf = requestAnimationFrame(tweenStep);
  return span;
}

// Drop all tween state (target switch: the new server's numbers shouldn't
// interpolate from the old server's).
function resetAnims() {
  activeTweens.clear();
  animState.clear();
  if (tweenRaf) { cancelAnimationFrame(tweenRaf); tweenRaf = null; }
}

// Build a card-sub fragment from mixed parts: plain strings pass through;
// [key, value, fmt] tuples render as animated numSpans.
function subOf(...parts) {
  const frag = document.createDocumentFragment();
  for (const p of parts) {
    if (typeof p === "string") frag.append(p);
    else frag.append(numSpan(p[0], p[1], p[2]));
  }
  return frag;
}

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
  // view switching
  document.querySelectorAll(".view-btn").forEach((btn) => {
    btn.onclick = () => switchView(btn.dataset.view);
  });
  $("#backbtn").onclick = () => showPooled();
  if (state.targets.length) {
    selectTarget(state.targets[0].url);
    showPooled();  // start in pooled view
  }
  else showBanner("No targets configured.", true);
}

function showPooled() {
  state.view = "pooled";
  $("#pooled").classList.remove("hidden");
  $("#cards").classList.add("hidden");
  $("#spec").classList.add("hidden");
  $("#paramsbox").classList.add("hidden");
  $("#modelsbox").classList.add("hidden");
  $("#rawbox").classList.add("hidden");
  $("#backbtn").classList.add("hidden");
  clearInterval(state.timer);
  pollPooled();
  state.timer = setInterval(pollPooled, 2000);
}

function showDetail(target, model) {
  state.view = "detail";
  state.target = target;
  state.model = model;
  state.rawLoaded = false;
  resetAnims();
  $("#pooled").classList.add("hidden");
  $("#cards").classList.remove("hidden");
  $("#rawbox").classList.remove("hidden");
  $("#backbtn").classList.remove("hidden");
  document.querySelectorAll(".target-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.url === target));
  clearInterval(state.timer);
  poll();
  state.timer = setInterval(poll, state.pollMs);
}

async function pollPooled() {
  if (state.pooledPolling) return;
  state.pooledPolling = true;
  try {
    const r = await fetch("/api/all");
    const d = await r.json();
    state.pooledData = d;
    setConn(true, "updated " + new Date().toLocaleTimeString());
    renderPooled(d);
  } catch (e) {
    setConn(false, "unreachable");
    showBanner("Failed to load pooled view: " + e.message, false);
  }
  state.pooledPolling = false;
}

function renderPooled(d) {
  const div = $("#pooledtable");
  div.innerHTML = "";
  const tbl = el("table", "tbl");
  const thead = el("thead");
  const hr = el("tr");
  for (const h of ["Target", "Model", "Status", "Prompt t/s", "Gen t/s", "Cache hit", "Active", "Prompt tok", "Gen tok"])
    hr.appendChild(el("th", null, h));
  thead.appendChild(hr);
  tbl.appendChild(thead);
  const tbody = el("tbody");
  for (const t of d.targets || []) {
    if (t.error) {
      const tr = el("tr");
      const td = el("td", null, t.name + ": " + t.error);
      td.colSpan = 9;
      tr.appendChild(td);
      tbody.appendChild(tr);
      continue;
    }
    for (const m of t.models || []) {
      const tr = el("tr");
      tr.style.cursor = "pointer";
      tr.onclick = () => showDetail(t.url, m.id);
      tr.appendChild(el("td", null, t.name));
      tr.appendChild(el("td", null, m.id));
      const tdStatus = el("td");
      tdStatus.appendChild(el("span", "badge " + (m.status || "unloaded"), m.status || "?"));
      tr.appendChild(tdStatus);
      const rates = m.rates || {};
      tr.appendChild(el("td", null, rates.prompt != null ? fmtF(rates.prompt) : "—"));
      tr.appendChild(el("td", null, rates.gen != null ? fmtF(rates.gen) : "—"));
      const s = m.summary || {};
      tr.appendChild(el("td", null, s.cache_hit_rate != null ? fmtPct(s.cache_hit_rate) : "—"));
      tr.appendChild(el("td", null, s.requests_processing != null ? fmtInt(s.requests_processing) : "—"));
      tr.appendChild(el("td", null, s.prompt_tokens != null ? fmtInt(s.prompt_tokens) : "—"));
      tr.appendChild(el("td", null, s.predicted_tokens != null ? fmtInt(s.predicted_tokens) : "—"));
      tbody.appendChild(tr);
    }
  }
  tbl.appendChild(tbody);
  div.appendChild(tbl);
}

function switchView(view) {
  document.querySelectorAll(".view-btn").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.view === view));
  if (view === "cost") {
    $("main").classList.add("hidden");
    $("#banner").classList.add("hidden");
    $("#modelbar").classList.add("hidden");
    $("#status").classList.add("hidden");
    $("#costpage").classList.remove("hidden");
    renderCostPage();
  } else {
    $("main").classList.remove("hidden");
    $("#status").classList.remove("hidden");
    $("#costpage").classList.add("hidden");
    if (lastOverview) render(lastOverview);
  }
}

function selectTarget(url) {
  if (state.view === "pooled") {
    showDetail(url, null);  // clicking a target from pooled view drills into detail
    return;
  }
  state.target = url;
  state.model = null;
  state.resolvedModel = null;
  state.models = null;
  state.rawLoaded = false;
  resetAnims();  // a different server's numbers must not interpolate from this one's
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
// Each series scales independently (prompt max vs gen max) so a fast prompt
// phase doesn't squash the generation line into a blip. Current value shown
// as a colored label at the line head (HTML overlay — SVG text would distort
// under preserveAspectRatio="none").
function dualChart(hist, w = 400, h = 44) {
  if (!hist || hist.length < 2) return "";
  const t0 = hist[0].t, tN = hist[hist.length - 1].t;
  const span = Math.max(tN - t0, 1e-9);
  const maxP = Math.max(...hist.map((d) => d.prompt || 0), 1e-9);
  const maxG = Math.max(...hist.map((d) => d.gen || 0), 1e-9);
  const x = (t) => (((t - t0) / span) * w).toFixed(1);
  const yP = (v) => (h - 2 - (v / maxP) * (h - 4)).toFixed(1);
  const yG = (v) => (h - 2 - (v / maxG) * (h - 4)).toFixed(1);
  const line = (key, yfn) =>
    hist.map((d) => `${x(d.t)},${yfn(d[key] || 0)}`).join(" ");
  const last = hist[hist.length - 1];
  const lastP = last.prompt || 0, lastG = last.gen || 0;
  const xPct = (((last.t - t0) / span) * 100).toFixed(1);
  const yPctP = ((h - 2 - (lastP / maxP) * (h - 4)) / h * 100).toFixed(1);
  const yPctG = ((h - 2 - (lastG / maxG) * (h - 4)) / h * 100).toFixed(1);
  const ve = ' vector-effect="non-scaling-stroke"';
  return `<div class="chartwrap">` +
    `<svg class="spark dual" width="100%" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">` +
    `<polyline points="${line("prompt", yP)}" fill="none" stroke="var(--accent)" stroke-width="1.5"${ve}/>` +
    `<polyline points="${line("gen", yG)}" fill="none" stroke="var(--green)" stroke-width="1.5"${ve}/></svg>` +
    `<span class="chart-label prompt" style="left:${xPct}%;top:${yPctP}%">${fmtF(lastP)}</span>` +
    `<span class="chart-label gen" style="left:${xPct}%;top:${yPctG}%">${fmtF(lastG)}</span>` +
    `</div>` +
    `<div class="legend"><span><i style="background:var(--accent)"></i>prompt</span>` +
    `<span><i style="background:var(--green)"></i>generation</span></div>`;
}

// ---------- rendering ----------
// value/sub may be a string or a DOM node (numSpan for animated numbers).
function card(title, value, sub, extraHtml, valueCls) {
  const c = el("div", "card");
  c.appendChild(el("div", "card-title", title));
  const v = el("div", "card-value" + (valueCls ? " " + valueCls : ""));
  if (value instanceof Node) v.appendChild(value);
  else v.textContent = value;
  c.appendChild(v);
  if (sub) {
    const s = el("div", "card-sub");
    if (sub instanceof Node) s.appendChild(sub);
    else s.textContent = sub;
    c.appendChild(s);
  }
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
  // The cloud-cost card hosts editable price inputs. Rebuilding it on every
  // poll destroyed the focused input and any half-typed value, so it persists
  // across renders and is updated in place (inputs only re-valued when blurred).
  const savings = cards.querySelector(".card.savings");
  for (const ch of [...cards.children]) if (ch !== savings) ch.remove();
  if (!s) {
    if (savings) savings.remove();
    if (ov.role === "router" && !ov.model) {
      cards.appendChild(card("No model loaded", "—", "Select a model below or wait for autoload."));
    } else if (ov.model) {
      cards.appendChild(card("No metrics", ov.model,
        "model not loaded — no data until it is (wait for autoload or pick a loaded model above)."));
    } else {
      cards.appendChild(card("No metrics", "—", "see the warning above."));
    }
  } else {
    cards.appendChild(card("Prompt tokens", numSpan("prompt_tokens", s.prompt_tokens, fmtInt),
      live && rates.prompt ? subOf(["sub_rate_prompt", rates.prompt, fmtF], " tok/s now") : null));
    cards.appendChild(card("Cache hit", numSpan("cache_hit", s.cache_hit_rate, fmtPct),
      subOf(["cached_tokens", s.cached_tokens, fmtInt], " cached tokens")));
    cards.appendChild(card("Generated tokens", numSpan("predicted_tokens", s.predicted_tokens, fmtInt),
      live && rates.gen ? subOf(["sub_rate_gen", rates.gen, fmtF], " tok/s now") : null));

    // Combined throughput card: prompt + generation on one time axis,
    // live rates from /slots diffs (updates *during* a turn), server-side
    // 5-min history (survives reload).
    const speedCard = el("div", "card");
    speedCard.appendChild(el("div", "card-title", "Prompt / generation speed"));
    const nowVal = el("div", "card-value small");
    if (live && (rates.prompt || rates.gen)) {
      nowVal.append(numSpan("rate_prompt", rates.prompt, fmtF), " t/s prompt · ",
        numSpan("rate_gen", rates.gen, fmtF), " t/s gen");
    } else {
      nowVal.textContent = "idle — no activity in the last poll";
    }
    speedCard.appendChild(nowVal);
    const lifeSub = el("div", "card-sub");
    lifeSub.append("lifetime ", numSpan("tps_prompt_life", s.prompt_tps_lifetime, fmtF),
      " / ", numSpan("tps_gen_life", s.gen_tps_lifetime, fmtF), " t/s");
    speedCard.appendChild(lifeSub);
    const chartHtml = dualChart(ov.history);
    if (chartHtml) speedCard.insertAdjacentHTML("beforeend", chartHtml);
    else speedCard.appendChild(el("div", "card-sub", "chart appears after the first second of traffic"));
    cards.appendChild(speedCard);

    cards.appendChild(card("Active requests", numSpan("requests_processing", s.requests_processing, fmtInt),
      subOf(["requests_deferred", s.requests_deferred, fmtInt], " deferred · ",
        ["busy_slots", s.busy_slots_avg, (x) => fmtF(x, 2)], " busy slots/decode"),
      null, s.requests_processing > 0 ? "hot" : null));
    cards.appendChild(card("Max sequence", numSpan("max_seq_len", s.max_seq_len, fmtInt),
      subOf(["decode_calls", s.decode_calls, fmtInt], " decode calls")));
    if (s.speculative && s.speculative.draft_tokens > 0) {
      cards.appendChild(card("Speculative accept", numSpan("spec_accept", s.speculative.accept_rate, fmtPct),
        subOf(["spec_acc_tok", s.speculative.accepted_tokens, fmtInt], "/",
          ["spec_draft_tok", s.speculative.draft_tokens, fmtInt], " tokens · ",
          ["spec_drafts", s.speculative.drafts, fmtInt], " drafts")));
    }
    if (savings) updateSavings(savings, ov);
    else cards.appendChild(renderSavings(ov));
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

  const c = el("div", "card savings");
  c.appendChild(el("div", "card-title", "Cloud-equivalent cost"));
  const val = el("div", "card-value");
  val.append("$", numSpan("savings_total", total, (x) => x.toFixed(2)));
  c.appendChild(val);
  const sub = el("div", "card-sub");
  sub.append(subOf(["sav_in_tok", inTok, fmtInt], " in + ",
    ["sav_out_tok", outTok, fmtInt], " out tokens, lifetime"));
  c.appendChild(sub);

  const form = el("div", "priceform");
  for (const [key, label] of [["in", "$/1M in"], ["out", "$/1M out"]]) {
    const lab = el("label", "pricelabel", label);
    const inp = el("input", "priceinput");
    inp.type = "number"; inp.min = "0"; inp.step = "0.01"; inp.value = prices[key];
    inp.dataset.price = key;
    inp.addEventListener("keydown", (e) => { if (e.key === "Enter") inp.blur(); });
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

function updateSavings(card, ov) {
  const s = ov.metrics_summary;
  const prices = getPrices();
  const inTok = (s.prompt_tokens || 0) + (s.cached_tokens || 0);
  const outTok = s.predicted_tokens || 0;
  const total = (inTok / 1e6) * prices.in + (outTok / 1e6) * prices.out;

  const val = card.querySelector(".card-value");
  val.textContent = "";
  val.append("$", numSpan("savings_total", total, (x) => x.toFixed(2)));

  const sub = card.querySelector(".card-sub");
  sub.textContent = "";
  sub.append(subOf(["sav_in_tok", inTok, fmtInt], " in + ",
    ["sav_out_tok", outTok, fmtInt], " out tokens, lifetime"));

  for (const inp of card.querySelectorAll(".priceinput")) {
    if (document.activeElement !== inp) inp.value = prices[inp.dataset.price];
  }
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
    row.appendChild(numSpan("spec_pos_" + p.position, p.value, fmtInt, "val"));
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

// ---------- cloud-cost page ----------
let costProvider = "deepseek";
let costModel = "deepseek-chat";

function renderCostPage() {
  const provSel = $("#costprovider");
  const modelSel = $("#costmodel");
  const inInput = $("#costin");
  const outInput = $("#costout");
  const hitInput = $("#costhit");
  const hitLabel = $("#costhitlabel");
  const offPeakCheck = $("#costoffpeak");

  // populate provider dropdown
  provSel.innerHTML = "";
  for (const p of CLOUD_PROVIDERS) {
    const opt = el("option", null, p.name + " (" + p.region + ")");
    opt.value = p.id;
    provSel.appendChild(opt);
  }
  provSel.value = costProvider;

  function populateModels() {
    const prov = CLOUD_PROVIDERS.find((p) => p.id === provSel.value);
    modelSel.innerHTML = "";
    if (!prov) return;
    for (const m of prov.models) {
      const opt = el("option", null, m.id);
      opt.value = m.id;
      modelSel.appendChild(opt);
    }
    costModel = prov.models[0]?.id || "custom";
    modelSel.value = costModel;
    updatePrices();
  }

  function updatePrices() {
    const prices = getProviderPrices(costProvider, costModel);
    inInput.value = prices.in;
    outInput.value = prices.out;
    if (prices.cacheHit != null) {
      hitInput.value = prices.cacheHit;
      hitLabel.classList.remove("hidden");
    } else {
      hitLabel.classList.add("hidden");
    }
    offPeakCheck.disabled = !prices.offPeak;
    offPeakCheck.checked = prices.offPeak ? isOffPeakNow(prices) : false;
    renderBreakdown();
    renderCompare();
  }

  provSel.onchange = () => {
    costProvider = provSel.value;
    populateModels();
  };
  modelSel.onchange = () => {
    costModel = modelSel.value;
    updatePrices();
  };
  inInput.onchange = () => {
    const v = parseFloat(inInput.value);
    if (isFinite(v) && v >= 0) {
      const prices = getProviderPrices(costProvider, costModel);
      setProviderPrices(costProvider, costModel, { ...prices, in: v });
      updatePrices();
    }
  };
  outInput.onchange = () => {
    const v = parseFloat(outInput.value);
    if (isFinite(v) && v >= 0) {
      const prices = getProviderPrices(costProvider, costModel);
      setProviderPrices(costProvider, costModel, { ...prices, out: v });
      updatePrices();
    }
  };
  hitInput.onchange = () => {
    const v = parseFloat(hitInput.value);
    if (isFinite(v) && v >= 0) {
      const prices = getProviderPrices(costProvider, costModel);
      setProviderPrices(costProvider, costModel, { ...prices, cacheHit: v });
      updatePrices();
    }
  };
  offPeakCheck.onchange = () => renderBreakdown();

  populateModels();
}

function renderBreakdown() {
  const div = $("#costbreakdown");
  div.innerHTML = "";
  if (!lastOverview || !lastOverview.metrics_summary) {
    div.textContent = "No metrics loaded — select a target and model first.";
    return;
  }
  const prices = getProviderPrices(costProvider, costModel);
  const useOffPeak = $("#costoffpeak").checked;
  const cost = computeCloudCost(lastOverview.metrics_summary, prices, useOffPeak);
  if (!cost) {
    div.textContent = "No cost data.";
    return;
  }

  const tbl = el("table");
  const thead = el("thead");
  const hr = el("tr");
  for (const h of ["Component", "Tokens", "Price/1M", "Cost"]) hr.appendChild(el("th", null, h));
  thead.appendChild(hr);
  tbl.appendChild(thead);

  const tbody = el("tbody");
  const rows = [
    ["Cache hit", cost.hitTok, cost.hitPrice, cost.costHit],
    ["Cache miss (fresh input)", cost.missTok, prices.in, cost.costMiss],
    ["Output", cost.outTok, prices.out, cost.costOut],
  ];
  for (const [label, tok, price, cost] of rows) {
    const tr = el("tr");
    tr.appendChild(el("td", null, label));
    tr.appendChild(el("td", null, fmtInt(tok)));
    tr.appendChild(el("td", null, "$" + fmtF(price, 3)));
    tr.appendChild(el("td", null, "$" + cost.toFixed(4)));
    tbody.appendChild(tr);
  }
  const totalRow = el("tr");
  totalRow.className = "total";
  totalRow.appendChild(el("td", null, "Total"));
  totalRow.appendChild(el("td"));
  totalRow.appendChild(el("td"));
  totalRow.appendChild(el("td", null, "$" + cost.total.toFixed(2)));
  tbody.appendChild(totalRow);
  tbl.appendChild(tbody);
  div.appendChild(tbl);

  if (useOffPeak && prices.offPeak) {
    const note = el("div", "card-sub");
    note.textContent = "Off-peak pricing active (×" + cost.factor + ")";
    div.appendChild(note);
  }
}

function renderCompare() {
  const div = $("#costcompare");
  div.innerHTML = "";
  if (!lastOverview || !lastOverview.metrics_summary) return;

  const h3 = el("h3", null, "Compare across providers (same token usage)");
  div.appendChild(h3);

  const tbl = el("table");
  const thead = el("thead");
  const hr = el("tr");
  for (const h of ["Provider", "Model", "Total"]) hr.appendChild(el("th", null, h));
  thead.appendChild(hr);
  tbl.appendChild(thead);

  const tbody = el("tbody");
  const results = [];
  for (const prov of CLOUD_PROVIDERS) {
    for (const model of prov.models) {
      const prices = getProviderPrices(prov.id, model.id);
      const cost = computeCloudCost(lastOverview.metrics_summary, prices, false);
      if (cost) results.push({ prov: prov.name, model: model.id, total: cost.total });
    }
  }
  results.sort((a, b) => a.total - b.total);
  for (const r of results.slice(0, 10)) {
    const tr = el("tr");
    tr.appendChild(el("td", null, r.prov));
    tr.appendChild(el("td", null, r.model));
    tr.appendChild(el("td", null, "$" + r.total.toFixed(2)));
    tbody.appendChild(tr);
  }
  tbl.appendChild(tbody);
  div.appendChild(tbl);
}

init();
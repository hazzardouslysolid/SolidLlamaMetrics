// Cloud pricing for the cost comparison page: provider presets + cache-aware
// cost model. Prices are rough mid-2026 list prices (USD per 1M tokens), editable
// by the user and persisted in localStorage. DeepSeek-style cache-hit billing:
// cached prompt tokens are significantly cheaper than fresh input.

const CLOUD_PRICES_KEY = "***";

const CLOUD_PROVIDERS = [
  // US
  { id: "openai", name: "OpenAI", region: "US", models: [
    { id: "gpt-4o", in: 5.0, out: 15.0 },
    { id: "gpt-4o-mini", in: 0.15, out: 0.60 },
    { id: "gpt-4-turbo", in: 10.0, out: 30.0 },
  ]},
  { id: "anthropic", name: "Anthropic", region: "US", models: [
    { id: "claude-3.5-sonnet", in: 3.0, out: 15.0 },
    { id: "claude-3.5-haiku", in: 0.80, out: 4.0 },
    { id: "claude-3-opus", in: 15.0, out: 75.0 },
  ]},
  { id: "google", name: "Google", region: "US", models: [
    { id: "gemini-1.5-pro", in: 3.5, out: 15.0 },
    { id: "gemini-1.5-flash", in: 0.35, out: 2.55 },
  ]},
  { id: "xai", name: "xAI", region: "US", models: [
    { id: "grok-2", in: 5.0, out: 15.0 },
  ]},
  { id: "mistral", name: "Mistral", region: "EU", models: [
    { id: "mistral-large", in: 2.0, out: 6.0 },
    { id: "mistral-small", in: 0.20, out: 0.60 },
  ]},
  // Neo-cloud
  { id: "groq", name: "Groq", region: "Neo-cloud", models: [
    { id: "llama-3.3-70b", in: 0.59, out: 0.79 },
    { id: "mixtral-8x7b", in: 0.24, out: 0.24 },
  ]},
  { id: "together", name: "Together AI", region: "Neo-cloud", models: [
    { id: "llama-3.3-70b", in: 0.88, out: 0.88 },
    { id: "qwen-2.5-72b", in: 0.90, out: 0.90 },
  ]},
  { id: "fireworks", name: "Fireworks", region: "Neo-cloud", models: [
    { id: "llama-3.3-70b", in: 0.90, out: 0.90 },
  ]},
  { id: "deepinfra", name: "DeepInfra", region: "Neo-cloud", models: [
    { id: "deepseek-v3", in: 0.90, out: 2.90 },
    { id: "qwen-2.5-72b", in: 0.90, out: 0.90 },
  ]},
  // Chinese
  { id: "deepseek", name: "DeepSeek", region: "China", models: [
    { id: "deepseek-chat", in: 0.27, out: 1.10, cacheHit: 0.07, offPeak: { factor: 0.5, hoursUTC: [16, 1] } },
    { id: "deepseek-coder", in: 0.14, out: 0.28, cacheHit: 0.014 },
  ]},
  { id: "qwen", name: "Alibaba Qwen", region: "China", models: [
    { id: "qwen-max", in: 2.80, out: 11.20 },
    { id: "qwen-plus", in: 1.12, out: 4.48 },
    { id: "qwen-turbo", in: 0.28, out: 0.56 },
  ]},
  { id: "zhipu", name: "Zhipu GLM", region: "China", models: [
    { id: "glm-4", in: 1.40, out: 1.40 },
    { id: "glm-3-turbo", in: 0.14, out: 0.14 },
  ]},
  { id: "moonshot", name: "Moonshot Kimi", region: "China", models: [
    { id: "moonshot-v1-128k", in: 8.40, out: 8.40 },
    { id: "moonshot-v1-32k", in: 4.20, out: 4.20 },
  ]},
  { id: "baidu", name: "Baidu ERNIE", region: "China", models: [
    { id: "ernie-4.0", in: 2.80, out: 8.40 },
    { id: "ernie-3.5", in: 1.40, out: 4.20 },
  ]},
  { id: "doubao", name: "ByteDance Doubao", region: "China", models: [
    { id: "doubao-pro", in: 0.70, out: 1.40 },
  ]},
  // Custom
  { id: "custom", name: "Custom", region: "—", models: [
    { id: "custom", in: 3.0, out: 15.0 },
  ]},
];

function getCloudPrices() {
  try {
    const p = JSON.parse(localStorage.getItem(CLOUD_PRICES_KEY) || "null");
    if (p && typeof p === "object") return p;
  } catch (e) { /* ignore */ }
  return {};
}

function setCloudPrices(p) {
  localStorage.setItem(CLOUD_PRICES_KEY, JSON.stringify(p));
}

function getProviderPrices(providerId, modelId) {
  const all = getCloudPrices();
  const key = providerId + "|" + modelId;
  if (all[key]) return all[key];
  const prov = CLOUD_PROVIDERS.find((p) => p.id === providerId);
  if (!prov) return { in: 3.0, out: 15.0 };
  const model = prov.models.find((m) => m.id === modelId);
  if (!model) return { in: 3.0, out: 15.0 };
  return { in: model.in, out: model.out, cacheHit: model.cacheHit };
}

function setProviderPrices(providerId, modelId, prices) {
  const all = getCloudPrices();
  all[providerId + "|" + modelId] = prices;
  setCloudPrices(all);
}

// Cache-aware cost model:
//   llamacpp:prompt_tokens_total EXCLUDES cached tokens (per Prometheus help text)
//   total input = prompt_tokens + cached_tokens
//   cache miss = prompt_tokens (fresh, billed at full price)
//   cache hit = cached_tokens (billed at cacheHit price if provider supports it, else same as input)
function computeCloudCost(summary, prices, useOffPeak = false) {
  if (!summary) return null;
  const inTok = (summary.prompt_tokens || 0) + (summary.cached_tokens || 0);
  const outTok = summary.predicted_tokens || 0;
  const hitTok = summary.cached_tokens || 0;
  const missTok = summary.prompt_tokens || 0;

  const hitPrice = prices.cacheHit != null ? prices.cacheHit : prices.in;
  let factor = 1.0;
  if (useOffPeak && prices.offPeak) {
    const now = new Date().getUTCHours();
    const [start, end] = prices.offPeak.hoursUTC;
    if (start < end ? (now >= start && now < end) : (now >= start || now < end)) {
      factor = prices.offPeak.factor;
    }
  }

  const costHit = (hitTok / 1e6) * hitPrice * factor;
  const costMiss = (missTok / 1e6) * prices.in * factor;
  const costOut = (outTok / 1e6) * prices.out * factor;
  const total = costHit + costMiss + costOut;

  return { hitTok, missTok, outTok, hitPrice, inTok, outTok, costHit, costMiss, costOut, total, factor };
}

function isOffPeakNow(prices) {
  if (!prices.offPeak) return false;
  const now = new Date().getUTCHours();
  const [start, end] = prices.offPeak.hoursUTC;
  return start < end ? (now >= start && now < end) : (now >= start || now < end);
}
// PE Revision: AI proxy (v2, hardened) - redeployed 3 Dec 2026 to pick up ALLOWED_ORIGINS
// Receives {model, max_tokens, system, messages} from a page, calls the AI provider with a server-side key and returns the reply.
//
// What this version adds over the first one:
//   * Only pages on an allowed site can use it (ALLOWED_ORIGINS, a comma-separated list such as "https://pe.elizabeth.example").
//     Browsers always send their site name, so this stops other websites using your credit.
//     It does NOT stop someone calling it from a script: for that, put the College sign-in in front of it (see IT notes).
//   * Only the model(s) in ALLOWED_MODELS are accepted (default: claude-sonnet-4-5).
//   * max_tokens is capped (MAX_TOKENS_CAP, default 2000) and the request size is capped (MAX_BODY_BYTES, default 5000000, enough for three photographed pages).
//   * Nothing a pupil writes is logged. Only a one-line count of calls is kept by the platform.
//   * CORS answers only for allowed sites (never "*").
//
// Environment variables (set in the hosting dashboard, never in the code):
//   ANTHROPIC_API_KEY   required
//   ALLOWED_ORIGINS     required: the site(s) the pages are served from
//   ALLOWED_MODELS      optional
//   MAX_TOKENS_CAP, MAX_BODY_BYTES  optional
//   RATE_PER_MIN        optional: calls per minute allowed from one address (default 30)
//   DAILY_CAP           optional: total calls per day this proxy will pass on (default 6000), a ceiling on cost if something goes wrong
// The two limits are kept in memory, per running instance: a safety net, not a replacement for College sign-in or a network rule in front of the proxy.

const hits = new Map(); let day = { d: '', n: 0 };
function limited(ip, perMin, dailyCap) {
  const now = Date.now(), today = new Date(now).toISOString().slice(0, 10);
  if (day.d !== today) day = { d: today, n: 0 };
  if (day.n >= dailyCap) return 'daily';
  const a = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (a.length >= perMin) { hits.set(ip, a); return 'minute'; }
  a.push(now); hits.set(ip, a); day.n++;
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(t => now - t < 60000)) hits.delete(k);
  return '';
}
const list = (v, d) => String(v || d || "").split(",").map(s => s.trim()).filter(Boolean);

exports.handler = async function (event) {
  const origins = list(process.env.ALLOWED_ORIGINS, "");
  const models = list(process.env.ALLOWED_MODELS, "claude-sonnet-4-5");
  const tokenCap = Number(process.env.MAX_TOKENS_CAP) || 2000;
  const bodyCap = Number(process.env.MAX_BODY_BYTES) || 5000000;
  const reqOrigin = (event.headers && (event.headers.origin || event.headers.Origin)) || "";
  const allowed = origins.length > 0 && origins.indexOf(reqOrigin) > -1;
  const headers = {
    "Access-Control-Allow-Origin": allowed ? reqOrigin : "null",
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
  };
  if (event.httpMethod === "OPTIONS") return { statusCode: allowed ? 200 : 403, headers, body: "" };
  if (event.httpMethod !== "POST") return { statusCode: 405, headers, body: "Method not allowed" };
  if (!origins.length) return { statusCode: 500, headers, body: "Server is missing ALLOWED_ORIGINS" };
  if (!allowed) return { statusCode: 403, headers, body: "This site is not allowed to use the proxy" };
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { statusCode: 500, headers, body: "Server is missing ANTHROPIC_API_KEY" };
  const ip = (event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['x-forwarded-for'] || event.headers['client-ip'])) || 'unknown';
  const lim = limited(String(ip).split(',')[0].trim(), Number(process.env.RATE_PER_MIN) || 30, Number(process.env.DAILY_CAP) || 6000);
  if (lim) return { statusCode: 429, headers: Object.assign({ 'Retry-After': lim === 'minute' ? '60' : '3600' }, headers), body: 'Too many requests, try again shortly' };
  const raw = event.body || "";
  if (Buffer.byteLength(raw, "utf8") > bodyCap) return { statusCode: 413, headers, body: "Request too large" };
  let payload;
  try { payload = JSON.parse(raw || "{}"); } catch (e) { return { statusCode: 400, headers, body: "Invalid JSON in request" }; }
  const model = payload.model || models[0];
  if (models.indexOf(model) < 0) return { statusCode: 400, headers, body: "Model not allowed" };
  const max_tokens = Math.min(Math.max(parseInt(payload.max_tokens, 10) || 1000, 1), tokenCap);
  const system = typeof payload.system === "string" ? payload.system : undefined;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (!messages.length || messages.length > 40) return { statusCode: 400, headers, body: "Bad messages" };
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens, system, messages }),
    });
    const text = await res.text();
    return { statusCode: res.ok ? 200 : res.status, headers, body: text };
  } catch (err) {
    return { statusCode: 502, headers, body: "Upstream error" };
  }
};

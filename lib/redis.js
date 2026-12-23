// Minimal Upstash Redis REST client (no SDK dependency).
// Env: UPSTASH_REDIS_REST_URL/TOKEN or KV_REST_API_URL/TOKEN (Vercel Marketplace).
// All helpers are best-effort: callers must tolerate `null` when Redis is absent or slow.

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;

// Upstash answers HTTP 200 with a per-command { error } once the monthly request quota is
// used up ("ERR max requests limit exceeded"). That used to be read as empty data: /stats showed
// zero traffic and payment alerts stopped (2026-12). Now it counts as "Redis absent" and calls
// pause for a while, so callers use their fallbacks and say so.
const QUOTA_RE = /max requests limit exceeded/i;
const PAUSE_MS = 10 * 60 * 1000;
let pausedUntil = 0;
let lastError = null;

const configured = () => Boolean(REDIS_URL && REDIS_TOKEN);
const enabled = () => configured() && Date.now() >= pausedUntil;
const status = () => ({ configured: configured(), quotaExceeded: Date.now() < pausedUntil, lastError });

function pauseForQuota(msg) {
  lastError = String(msg).slice(0, 160);
  pausedUntil = Date.now() + PAUSE_MS;
  console.error("[redis] monthly quota used up; Redis calls paused for 10 min");
}

// Run a pipeline of commands. Returns array of { result } | { error }, or null on failure.
async function pipeline(commands, timeoutMs = 1500) {
  if (!enabled()) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${REDIS_URL}/pipeline`, {
      method: "POST",
      headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(commands),
      signal: ctrl.signal,
    });
    if (!r.ok) {
      const text = await r.text().catch(() => "");
      if (QUOTA_RE.test(text)) { pauseForQuota(text); return null; }
      throw new Error(`redis ${r.status}`);
    }
    const out = await r.json();
    const bad = Array.isArray(out) ? out.find((x) => x && x.error) : out && out.error ? out : null;
    if (bad) {
      if (QUOTA_RE.test(String(bad.error))) { pauseForQuota(bad.error); return null; }
      lastError = String(bad.error).slice(0, 160);
      console.error("[redis] command error:", lastError);
    }
    return out;
  } catch (e) {
    lastError = String(e.message).slice(0, 160);
    console.error("[redis]", e.message);
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function get(key) {
  const out = await pipeline([["GET", key]]);
  return out?.[0]?.result ?? null;
}

async function setex(key, ttlSec, value) {
  return pipeline([["SET", key, value, "EX", ttlSec]]);
}

module.exports = { enabled, configured, status, pipeline, get, setex };

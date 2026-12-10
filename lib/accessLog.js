// Access logging -> Upstash Redis (REST). No extra dependencies.
//
// Why: Vercel Hobby keeps runtime logs ~1h and Web Analytics doesn't see API
// calls, so we had no way to tell "nobody came" from "came, saw 402, left".
//
// Env (either pair works; Vercel Marketplace Upstash integration injects KV_*):
//   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
//   KV_REST_API_URL        / KV_REST_API_TOKEN
//   STATS_KEY   - secret for GET /stats?key=...
//   LOG_SALT    - optional salt for IP hashing
// If Redis env is missing, events are only console.log'd (no behavior change).

const crypto = require("crypto");
const redisClient = require("./redis");
const { sendTelegram, isExternalPayer, short } = require("./notify");

const SALT = process.env.LOG_SALT || "mgo";
if (!process.env.LOG_SALT) console.warn("[ACCESS] LOG_SALT not set; IP hashes use a public default salt");
const TTL = 60 * 60 * 24 * 120; // keep daily keys 120 days
const RECENT_MAX = 2000;
const SKIP = new Set(["/favicon.ico", "/robots.txt"]);
const KNOWN = /^\/(gas\/(demo|basic|premium)|prices|mcp|llms\.txt|skill\.md|openapi\.json|health|stats|\.well-known\/[\w.-]+)?$/;

const enabled = redisClient.enabled;
const redis = (cmds) => redisClient.pipeline(cmds).then((r) => { if (!r) throw new Error("redis unavailable"); return r; });

function clientIp(req) {
  // Cloudflare sets cf-connecting-ip to the true client (cannot be spoofed through CF).
  if (req.headers["cf-connecting-ip"]) return req.headers["cf-connecting-ip"];
  // Vercel sets x-real-ip / x-vercel-forwarded-for to the true client; x-forwarded-for can be spoofed upstream.
  return req.headers["x-real-ip"] || req.headers["x-vercel-forwarded-for"]?.split(",")[0]?.trim()
    || req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket?.remoteAddress || "unknown";
}

// Pull the payer address out of an x402 payment header (v1 X-PAYMENT or v2 Payment-Signature).
function payerFrom(req) {
  const raw = req.headers["payment-signature"] || req.headers["x-payment"];
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(String(raw), "base64").toString("utf8"));
    const from = j?.payload?.authorization?.from || j?.payload?.from || j?.authorization?.from;
    return from ? String(from).toLowerCase() : "unparsed";
  } catch {
    return "unparsed";
  }
}

function waitUntil(p) {
  // Cloudflare Workers: set by worker.js from `cloudflare:workers`.
  if (typeof globalThis.__cfWaitUntil === "function") {
    try { globalThis.__cfWaitUntil(p); return p; } catch {}
  }
  try {
    const ctx = globalThis[Symbol.for("@vercel/request-context")]?.get?.();
    if (ctx?.waitUntil) return ctx.waitUntil(p);
  } catch {}
  return p;
}

function record(ev) {
  console.log("[ACCESS]", JSON.stringify(ev));
  if (!enabled()) return;
  const day = ev.ts.slice(0, 10);
  const field = `${ev.method} ${ev.path} ${ev.status}${ev.payer ? " +pay" : ""}`;
  // Upstash free tier counts every command, so TTLs are refreshed on ~1 in 10
  // requests instead of every request (daily keys get many hits; a rare key
  // without TTL is harmless).
  const refreshTtl = Math.random() < 0.1;
  const ttl = (key) => (refreshTtl ? [["EXPIRE", key, TTL]] : []);
  // Bot noise (MCP handshakes/tool listings from directory crawlers, unknown
  // paths, 404s) is only counted, not detailed: it is ~60% of traffic.
  const noise = (ev.path === "/mcp" && !String(ev.mcp || "").startsWith("tools/call")) || ev.path === "(other)" || ev.status === 404;
  if (noise && !ev.payer) {
    waitUntil(redis([["HINCRBY", `mgo:d:${day}`, field, 1], ...ttl(`mgo:d:${day}`)]).catch(() => {}));
    return;
  }
  const cmds = [
    ["HINCRBY", `mgo:d:${day}`, field, 1], ...ttl(`mgo:d:${day}`),
    ["PFADD", `mgo:ip:${day}`, ev.ip], ...ttl(`mgo:ip:${day}`),
    ["HINCRBY", `mgo:ua:${day}`, ev.ua || "-", 1], ...ttl(`mgo:ua:${day}`),
    ["LPUSH", "mgo:recent", JSON.stringify(ev)],
    ["LTRIM", "mgo:recent", 0, RECENT_MAX - 1],
  ];
  const paidPath = /^\/gas\/(basic|premium)$/.test(ev.path);
  if (paidPath) {
    cmds.push(["PFADD", `mgo:ippaid:${day}`, ev.ip], ["EXPIRE", `mgo:ippaid:${day}`, TTL]);
  }
  if (ev.payer) {
    cmds.push(["HINCRBY", `mgo:payer:${day}`, `${ev.payer} ${ev.status}`, 1], ["EXPIRE", `mgo:payer:${day}`, TTL]);
  }
  // Successful external payment: lifetime counters + Telegram alert
  // (first payment of each wallet per day only, so a polling agent cannot spam the owner).
  const settled = paidPath && ev.status === 200 && isExternalPayer(ev.payer);
  let idx = -1;
  if (settled) {
    idx = cmds.length;
    cmds.push(
      ["HINCRBY", "mgo:payers:count", ev.payer, 1],
      ["HSETNX", "mgo:payers:first", ev.payer, day],
      ["HINCRBY", `mgo:paydaily:${day}`, ev.payer, 1],
      ["EXPIRE", `mgo:paydaily:${day}`, 60 * 60 * 24 * 3],
    );
  }
  const job = redis(cmds)
    .then(async (out) => {
      if (!settled) return;
      const total = Number(out[idx]?.result || 0);
      const isNew = Number(out[idx + 1]?.result || 0) === 1;
      const today = Number(out[idx + 2]?.result || 0);
      if (today !== 1) return;
      const price = ev.path === "/gas/premium" ? "0.002" : "0.001";
      await sendTelegram(
        `[MGO 결제] $${price} · ${ev.path.slice(1)}\n` +
        `지갑 ${short(ev.payer)} · ${isNew ? "처음 온 지갑" : `다시 온 지갑(누적 ${total}회)`}` +
        (ev.country ? ` · ${ev.country}` : "") +
        `\n(같은 지갑은 하루 첫 결제만 알려드립니다)`
      );
    })
    .catch((e) => console.error("[ACCESS] redis fail", e.message));
  waitUntil(job);
}

function accessLog(req, res, next) {
  if (req.method === "OPTIONS") return next();
  const start = Date.now();
  const rawPath = (req.originalUrl || req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
  if (SKIP.has(rawPath)) return next();

  res.on("finish", () => {
    if (rawPath === "/stats") return; // don't count our own stats reads
    const path = KNOWN.test(rawPath) ? rawPath : "(other)";
    record({
      ts: new Date().toISOString(),
      method: req.method,
      path,
      raw: path === "(other)" ? rawPath.slice(0, 80) : undefined,
      status: res.statusCode,
      ms: Date.now() - start,
      ip: crypto.createHash("sha256").update(SALT + clientIp(req)).digest("hex").slice(0, 12),
      ua: String(req.headers["user-agent"] || "").slice(0, 120),
      ref: req.headers["referer"] ? String(req.headers["referer"]).slice(0, 120) : undefined,
      country: req.headers["cf-ipcountry"] || req.headers["x-vercel-ip-country"] || undefined,
      mcp: req.body?.method && rawPath === "/mcp" ? `${req.body.method}${req.body.params?.name ? ":" + req.body.params.name : ""}` : undefined,
      payer: payerFrom(req) || undefined,
    });
  });
  next();
}

function keyMatches(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// GET /stats?days=14&recent=50  with header `x-stats-key: STATS_KEY` (query ?key= still accepted)
async function statsHandler(req, res) {
  const key = process.env.STATS_KEY;
  if (!keyMatches(req.headers["x-stats-key"] || req.query.key, key)) return res.status(404).json({ error: "Not found" });
  if (!enabled()) return res.status(503).json({ error: "Redis not configured" });

  const days = Math.min(Number(req.query.days) || 14, 120);
  const recentN = Math.min(Number(req.query.recent) || 50, RECENT_MAX);
  const dates = [];
  for (let i = 0; i < days; i++) dates.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));

  const cmds = [];
  for (const d of dates) {
    cmds.push(["HGETALL", `mgo:d:${d}`], ["PFCOUNT", `mgo:ip:${d}`], ["PFCOUNT", `mgo:ippaid:${d}`], ["HGETALL", `mgo:ua:${d}`], ["HGETALL", `mgo:payer:${d}`]);
  }
  cmds.push(["LRANGE", "mgo:recent", 0, recentN - 1]);
  const out = await redis(cmds);
  const toObj = (arr) => {
    const o = {};
    if (!Array.isArray(arr)) return o;
    for (let i = 0; i < arr.length; i += 2) o[arr[i]] = Number(arr[i + 1]);
    return o;
  };

  const daily = dates.map((d, i) => {
    const b = i * 5;
    const hits = toObj(out[b]?.result);
    return {
      date: d,
      total: Object.values(hits).reduce((a, n) => a + n, 0),
      uniqueIps: out[b + 1]?.result || 0,
      uniqueIpsOnPaidEndpoints: out[b + 2]?.result || 0,
      hits,
      userAgents: toObj(out[b + 3]?.result),
      payers: toObj(out[b + 4]?.result),
    };
  });
  const recentRaw = out[out.length - 1]?.result;
  const recent = (Array.isArray(recentRaw) ? recentRaw : []).map((s) => {
    try { return JSON.parse(s); } catch { return s; }
  });
  res.json({ generatedAt: new Date().toISOString(), daily, recent });
}

const statsHandlerSafe = (req, res) => statsHandler(req, res).catch((err) => {
  console.error("[stats]", err.message);
  if (!res.headersSent) res.status(500).json({ error: "stats unavailable" });
});

module.exports = { accessLog, statsHandler: statsHandlerSafe };

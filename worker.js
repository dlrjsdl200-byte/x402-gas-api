// Cloudflare Workers entry point (free plan).
// Runs the same Express app as before (api/index.js) through workerd's node:http
// support, so routes, prices and x402 discovery metadata stay in one place.
//
// Load-saving layers in front of Express:
//   1. Discovery docs (llms.txt, skill.md, .well-known/*, openapi.json, robots.txt)
//      are static assets built by scripts/build-static.js. Cloudflare serves them
//      without running this Worker (free, no CPU, not counted in the daily limit).
//   2. /gas/demo and /prices answers are cached at the edge for a few seconds, so
//      bots polling them do not trigger RPC / CoinGecko calls or Redis writes.
import http from "node:http";
import { handleAsNodeRequest } from "cloudflare:node";
import { env, waitUntil } from "cloudflare:workers";
import app from "./api/index.js";
import { weeklySummary } from "./lib/weekly.js";
import { sendQueued } from "./lib/notify.js";

const PORT = 8080; // routing key inside the isolate, not a real network port
http.createServer(app).listen(PORT);
globalThis.__cfWaitUntil = waitUntil;
globalThis.__ALERTS_KV = env.ALERTS; // payment alerts held outside Telegram hours (lib/notify.js)

const SELF_ORIGIN = "https://api.mgo.chain-ops.xyz";
const EDGE_CACHE_SEC = { "/gas/demo": 15, "/prices": 30 };
const PER_CLIENT_HEADERS = ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset", "Set-Cookie"];

async function cachedFetch(request, ttl) {
  const cache = caches.default;
  const key = new Request(request.url, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set("X-Edge-Cache", "HIT");
    return res;
  }
  const res = await handleAsNodeRequest(PORT, request);
  if (res.status === 200) {
    const copy = new Response(res.clone().body, res);
    for (const h of PER_CLIENT_HEADERS) copy.headers.delete(h);
    copy.headers.set("Cache-Control", `public, max-age=${ttl}`);
    waitUntil(cache.put(key, copy).catch(() => {}));
  }
  return res;
}

function route(request) {
  const url = new URL(request.url);
  const ttl = request.method === "GET" ? EDGE_CACHE_SEC[url.pathname.replace(/\/+$/, "")] : undefined;
  return ttl ? cachedFetch(request, ttl) : handleAsNodeRequest(PORT, request);
}

// Used by the MCP tools in api/index.js instead of a network round trip.
globalThis.__selfFetch = (path, init = {}) => route(new Request(SELF_ORIGIN + path, init));

export default {
  fetch(request) {
    // x-mgo-client names the caller for the demo limit and is set only by the MCP tools
    // (through __selfFetch above). A copy sent from outside is dropped here.
    if (request.headers.has("x-mgo-client")) {
      const headers = new Headers(request.headers);
      headers.delete("x-mgo-client");
      request = new Request(request, { headers });
    }
    return route(request);
  },
  // Crons (KST): "0 12 * * *" = daily 21:00, held payment alerts; "30 12 * * 1" = Monday 21:30, weekly summary.
  async scheduled(controller, env, ctx) {
    const job = controller.cron === "30 12 * * 1" ? weeklySummary() : sendQueued();
    ctx.waitUntil(job.catch((e) => console.error("[cron]", controller.cron, e.message)));
  },
};

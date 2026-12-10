// Builds ./public (static assets for Cloudflare Workers) from the live Express app,
// so the static copies are byte-identical to what the code would answer.
// Run: node scripts/build-static.js   (wrangler runs it before every deploy/dev)
const fs = require("fs");
const path = require("path");

process.env.UPSTASH_REDIS_REST_URL = "";
process.env.UPSTASH_REDIS_REST_TOKEN = "";
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
process.env.LOG_SALT = process.env.LOG_SALT || "build";
const origLog = console.log;
console.log = (...a) => { if (String(a[0]).startsWith("[ACCESS]")) return; origLog(...a); };

const app = require("../api/index");
const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "public");
const DOCS = [
  "/skill.md",
  "/.well-known/mcp.json",
  "/.well-known/agent-card.json",
  "/.well-known/x402",
  "/.well-known/x402.json",
  "/openapi.json",
];

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, ".well-known"), { recursive: true });
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of DOCS) {
      const r = await fetch(base + p);
      if (!r.ok) throw new Error(`${p} -> ${r.status}`);
      fs.writeFileSync(path.join(OUT, p), Buffer.from(await r.arrayBuffer()));
    }
  } finally {
    server.close();
  }
  fs.copyFileSync(path.join(ROOT, "llms.txt"), path.join(OUT, "llms.txt"));
  fs.writeFileSync(path.join(OUT, "robots.txt"), "User-agent: *\nAllow: /\n");
  fs.writeFileSync(
    path.join(OUT, "_headers"),
    [
      "/*",
      "  Access-Control-Allow-Origin: *",
      "  Cache-Control: public, max-age=300",
      "/.well-known/x402",
      "  Content-Type: application/json; charset=utf-8",
      "/skill.md",
      "  Content-Type: text/markdown; charset=utf-8",
      "/llms.txt",
      "  Content-Type: text/plain; charset=utf-8",
      "",
    ].join("\n")
  );
  origLog(`[build-static] wrote ${DOCS.length + 2} files to public/`);
  process.exit(0);
})().catch((e) => {
  console.error("[build-static] failed:", e.message);
  process.exit(1);
});


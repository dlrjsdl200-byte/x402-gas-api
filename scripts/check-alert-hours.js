// Self-check for Telegram hours, the held-alert queue and "no Redis without a payment header".
// Run: node scripts/check-alert-hours.js  (no network: fetch and KV are fakes)
const assert = require("assert");
process.env.TELEGRAM_BOT_TOKEN = "t";
process.env.TELEGRAM_CHAT_ID = "c";
process.env.UPSTASH_REDIS_REST_URL = "https://redis.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "x";

const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), body: init?.body ? String(init.body) : "" });
  return new Response(String(url).includes("redis") ? "[]" : "{}", { status: 200 });
};
const store = new Map();
globalThis.__ALERTS_KV = {
  put: async (k, v) => void store.set(k, v),
  get: async (k) => store.get(k) ?? null,
  delete: async (k) => void store.delete(k),
  list: async ({ prefix }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })) }),
};
globalThis.__cfWaitUntil = (p) => p;

const { inTelegramHours, notifyOwner, sendQueued } = require("../lib/notify");
const { accessLog } = require("../lib/accessLog");
const at = (iso) => new Date(iso);

(async () => {
  assert.equal(inTelegramHours(at("2026-12-28T12:00:00Z")), true);  // 21:00 KST
  assert.equal(inTelegramHours(at("2026-12-28T11:59:00Z")), false); // 20:59 KST
  assert.equal(inTelegramHours(at("2026-12-28T23:59:00Z")), true);  // 08:59 KST
  assert.equal(inTelegramHours(at("2026-12-29T00:00:00Z")), false); // 09:00 KST

  await notifyOwner("[MGO 결제] $0.001 · gas/basic\n지갑 0xaaaa…bbbb · 처음 온 지갑\n(같은 지갑은 하루 첫 결제만 알려드립니다)", at("2026-12-28T05:30:00Z"));
  await notifyOwner("[API 길잡이 결제] $0.005 · recommend\n지갑 0xcccc…dddd · 처음 온 지갑", at("2026-12-28T08:10:00Z"));
  assert.equal(calls.length, 0, "daytime alerts must not reach Telegram");
  assert.equal(store.size, 2);

  await notifyOwner("night alert", at("2026-12-28T13:00:00Z"));
  assert.equal(calls.length, 1, "night alert goes out at once");

  calls.length = 0;
  assert.equal(await sendQueued(), 2);
  assert.equal(calls.length, 1, "held alerts go out as one message");
  const text = JSON.parse(calls[0].body).text;
  assert.ok(text.includes("12/28 14:30") && text.includes("12/28 17:10"), "KST times");
  assert.ok(!text.includes("하루 첫 결제만"), "repeated footnote dropped");
  assert.ok(text.endsWith("대표님이 하실 일: 없음"));
  assert.equal(store.size, 0);
  assert.equal(await sendQueued(), 0, "nothing left, nothing sent");

  // A request without a payment header must not touch Redis.
  calls.length = 0;
  const res = new (require("events"))();
  res.statusCode = 402;
  accessLog({ method: "GET", url: "/gas/basic", originalUrl: "/gas/basic", headers: { "user-agent": "probe" } }, res, () => {});
  res.emit("finish");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.filter((c) => c.url.includes("redis")).length, 0, "unpaid request wrote to Redis");

  console.log("ok:", text.split("\n")[0]);
})().catch((e) => { console.error(e); process.exit(1); });

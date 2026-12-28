// Telegram notifications (payment alerts, weekly summary).
// Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID. Missing env = silently disabled.
// SELF_PAY_WALLETS: comma-separated wallets whose payments are ours (keepalive), never alerted.

const selfWallets = () => new Set(String(process.env.SELF_PAY_WALLETS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean));

function isExternalPayer(payer) {
  return Boolean(payer) && payer !== "unparsed" && /^0x[0-9a-f]{40}$/.test(payer) && !selfWallets().has(payer);
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) console.error("[notify] telegram", r.status);
    return r.ok;
  } catch (e) {
    console.error("[notify]", e.message);
    return false;
  }
}

const short = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

// The owner takes Telegram only 21:00–09:00 KST (rule of 2026-12-11). Outside those hours a
// payment alert waits in Cloudflare KV (binding ALERTS, shared with x402 Guide; set by
// worker.js) and the 21:00 KST cron sends what has piled up as one message.
const kstHour = (now) => (now.getUTCHours() + 9) % 24;
const inTelegramHours = (now = new Date()) => kstHour(now) >= 21 || kstHour(now) < 9;

async function notifyOwner(text, now = new Date()) {
  if (inTelegramHours(now)) return sendTelegram(text);
  const kv = globalThis.__ALERTS_KV;
  if (!kv) { console.error("[notify] outside Telegram hours and no ALERTS queue: alert dropped"); return false; }
  await kv.put(`pending:${now.toISOString()}:${Math.random().toString(36).slice(2, 8)}`, text, { expirationTtl: 14 * 86400 });
  return true;
}

const MAX_DIGEST = 20; // Telegram caps a message at 4096 characters
async function sendQueued() {
  const kv = globalThis.__ALERTS_KV;
  if (!kv) return 0;
  const { keys } = await kv.list({ prefix: "pending:" });
  if (!keys.length) return 0;
  const items = [];
  for (const k of keys.slice(0, MAX_DIGEST)) {
    const text = await kv.get(k.name);
    if (!text) continue;
    const kst = new Date(new Date(k.name.split(":").slice(1, -1).join(":")).getTime() + 9 * 3600000);
    items.push(`${kst.toISOString().slice(5, 16).replace("-", "/").replace("T", " ")} ${text.replace(/\n\(같은 지갑은[^\n]*\)/, "")}`);
  }
  const more = keys.length - Math.min(keys.length, MAX_DIGEST);
  const ok = await sendTelegram(
    `[낮 동안 온 결제 알림 ${keys.length}건]\n\n${items.join("\n\n")}${more ? `\n\n외 ${more}건은 내일 함께 보내드립니다.` : ""}\n\n대표님이 하실 일: 없음`
  );
  if (ok) for (const k of keys.slice(0, MAX_DIGEST)) await kv.delete(k.name);
  return ok ? items.length : 0;
}

module.exports = { sendTelegram, notifyOwner, sendQueued, inTelegramHours, isExternalPayer, short };

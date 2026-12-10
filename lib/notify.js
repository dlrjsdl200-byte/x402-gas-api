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

module.exports = { sendTelegram, isExternalPayer, short };

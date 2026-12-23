// Weekly summary -> Telegram (Cloudflare cron, Monday 00:30 UTC = 09:30 KST).
// Reads the counters written by lib/accessLog.js. Plain Korean for the owner.
const redis = require("./redis");
const { sendTelegram, isExternalPayer, short } = require("./notify");

const PRICE = { "/gas/basic": 0.001, "/gas/premium": 0.002 };
const toObj = (arr) => {
  const o = {};
  if (!Array.isArray(arr)) return o;
  for (let i = 0; i < arr.length; i += 2) o[arr[i]] = Number(arr[i + 1]);
  return o;
};

async function buildWeeklySummary(now = new Date()) {
  // Previous 7 full UTC days (Mon..Sun when run on Monday).
  const dates = [];
  for (let i = 7; i >= 1; i--) dates.push(new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10));
  const cmds = [];
  for (const d of dates) cmds.push(["HGETALL", `mgo:d:${d}`], ["HGETALL", `mgo:payer:${d}`]);
  cmds.push(["HGETALL", "mgo:payers:first"], ["HGETALL", "mgo:payers:count"]);
  const out = await redis.pipeline(cmds, 5000);
  if (!out) {
    // Say so instead of staying silent: a silent week looked like "no traffic" in 2026-12.
    const st = redis.status ? redis.status() : {};
    if (!st.configured) return null;
    return [
      "[MGO 가스 API 주간 요약] 이번 주 통계를 읽지 못했습니다.",
      `- 원인: 기록 저장소(Upstash Redis) 응답 없음${st.quotaExceeded ? " (월 무료 한도 소진)" : ""}`,
      "- 이 기간의 호출·결제 기록은 비어 있을 수 있습니다. 결제는 수신 지갑의 온체인 입금으로 확인하세요.",
    ].join("\n");
  }

  let total = 0, req402 = 0, paidCalls = 0, revenue = 0, demo = 0, mcp = 0;
  const weekPayers = new Map(); // payer -> successful paid calls this week
  let selfPaid = 0;
  dates.forEach((d, i) => {
    const hits = toObj(out[i * 2]?.result);
    for (const [field, n] of Object.entries(hits)) {
      total += n;
      const [, path, status] = field.split(" ");
      if (status === "402") req402 += n;
      if (path === "/gas/demo") demo += n;
      if (path === "/mcp") mcp += n;
    }
    const payers = toObj(out[i * 2 + 1]?.result);
    for (const [field, n] of Object.entries(payers)) {
      const [payer, status] = field.split(" ");
      if (status !== "200") continue;
      if (!isExternalPayer(payer)) { if (/^0x[0-9a-f]{40}$/.test(payer)) selfPaid += n; continue; }
      weekPayers.set(payer, (weekPayers.get(payer) || 0) + n);
    }
    for (const [field, n] of Object.entries(hits)) {
      const [, path, status, pay] = field.split(" ");
      if (status === "200" && pay === "+pay" && PRICE[path]) { paidCalls += n; revenue += n * PRICE[path]; }
    }
  });
  const firstRaw = out[out.length - 2]?.result || [];
  const firstSeen = {};
  for (let i = 0; i < firstRaw.length; i += 2) firstSeen[firstRaw[i]] = firstRaw[i + 1];
  const counts = toObj(out[out.length - 1]?.result);

  // Self-payments (weekly keepalive, $0.001 basic) are not revenue.
  paidCalls = Math.max(0, paidCalls - selfPaid);
  revenue = Math.max(0, revenue - selfPaid * 0.001);
  let fresh = 0, back = 0;
  for (const p of weekPayers.keys()) (!firstSeen[p] || firstSeen[p] >= dates[0] ? fresh++ : back++);
  const repeatAllTime = Object.entries(counts).filter(([p, n]) => isExternalPayer(p) && n >= 2).length;
  const top = [...weekPayers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([p, n]) => `${short(p)} ${n}회`).join(", ");

  const lines = [
    `[MGO 가스 API 주간 요약] ${dates[0].slice(5).replace("-", "/")}~${dates[6].slice(5).replace("-", "/")}`,
    `- 전체 호출 ${total.toLocaleString()}회 (로봇 포함, 무료 체험 ${demo.toLocaleString()}회, MCP ${mcp.toLocaleString()}회)`,
    `- 결제 요구(402) ${req402.toLocaleString()}회 → 외부 실제 결제 ${paidCalls}회, 매출 약 $${revenue.toFixed(3)}`,
    `- 결제한 외부 지갑 ${weekPayers.size}곳 (처음 ${fresh} · 다시 온 ${back})${top ? `\n- 많이 낸 지갑: ${top}` : ""}`,
    `- 지금까지 2번 이상 결제한 외부 지갑: ${repeatAllTime}곳 (8주 판정 기준 3곳)`,
    "",
    "대표님이 하실 일: 없음",
  ];
  return lines.join("\n");
}

async function weeklySummary(now = new Date()) {
  const text = await buildWeeklySummary(now);
  if (text) await sendTelegram(text);
  return text;
}

module.exports = { weeklySummary, buildWeeklySummary };

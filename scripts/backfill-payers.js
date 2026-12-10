// One-time backfill for payment alerts / weekly summary:
// builds mgo:payers:first (wallet -> first paid day) and mgo:payers:count
// (wallet -> successful paid calls) from the daily mgo:payer:{day} hashes.
// Safe to re-run: aborts if the lifetime keys already exist.
const redis = require("../lib/redis");

(async () => {
  const existing = await redis.pipeline([["HLEN", "mgo:payers:count"], ["HLEN", "mgo:payers:first"]]);
  if (!existing) throw new Error("redis not configured");
  if (Number(existing[0].result) > 0 || Number(existing[1].result) > 0) { console.log("already backfilled; nothing to do"); return; }
  const days = [];
  for (let i = 125; i >= 0; i--) days.push(new Date(Date.now() - i * 86400000).toISOString().slice(0, 10));
  const out = await redis.pipeline(days.map((d) => ["HGETALL", `mgo:payer:${d}`]), 10000);
  const first = {}, count = {};
  days.forEach((d, i) => {
    const arr = out[i]?.result || [];
    for (let j = 0; j < arr.length; j += 2) {
      const [payer, status] = String(arr[j]).split(" ");
      if (status !== "200" || !/^0x[0-9a-f]{40}$/.test(payer)) continue;
      if (!first[payer]) first[payer] = d;
      count[payer] = (count[payer] || 0) + Number(arr[j + 1]);
    }
  });
  const wallets = Object.keys(first);
  if (!wallets.length) { console.log("no paid calls found"); return; }
  const cmds = [];
  for (const w of wallets) cmds.push(["HSETNX", "mgo:payers:first", w, first[w]], ["HINCRBY", "mgo:payers:count", w, count[w]]);
  await redis.pipeline(cmds, 10000);
  console.log(`backfilled ${wallets.length} wallets`);
  for (const w of wallets.sort((a, b) => first[a].localeCompare(first[b]))) console.log(`${w.slice(0, 6)}…${w.slice(-4)} first=${first[w]} paid=${count[w]}`);
})().catch((e) => { console.error(e.message); process.exit(1); });

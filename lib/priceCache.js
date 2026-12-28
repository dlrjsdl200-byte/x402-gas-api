// Native token USD prices (DefiLlama, CoinGecko fallback), cached per instance for a minute.
// No shared Redis copy any more: one GET a minute per isolate was a large share of the
// Upstash quota, and /prices and /gas/demo are already cached at the edge (worker.js).

const COINGECKO_IDS = {
  ETH: "ethereum",
  BNB: "binancecoin",
  POL: "polygon-ecosystem-token",
  AVAX: "avalanche-2",
  HYPE: "hyperliquid",
};

const CACHE_TTL_MS = 60_000;       // fresh window

let cachedPrices = null;
let lastFetchedAt = 0;
let fetchPromise = null;

// DefiLlama price API (free, no key, same CoinGecko ids). Tried first because
// CoinGecko's free API answers 429 to shared cloud egress IPs (Cloudflare
// Workers included); Binance/Bybit/Kraken also refuse Cloudflare egress.
async function fetchFromDefiLlama() {
  const ids = Object.values(COINGECKO_IDS).map((id) => `coingecko:${id}`).join(",");
  const res = await fetch(`https://coins.llama.fi/prices/current/${ids}`, { headers: { Accept: "application/json", "User-Agent": "mgo-gas-api (+https://chain-ops.xyz)" }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`DefiLlama API error: ${res.status}`);
  const data = await res.json();
  const prices = {};
  for (const [symbol, geckoId] of Object.entries(COINGECKO_IDS)) prices[symbol] = data.coins?.[`coingecko:${geckoId}`]?.price ?? 0;
  if (!(prices.ETH > 0)) throw new Error("DefiLlama returned no ETH price");
  return prices;
}

async function fetchPrices() {
  try {
    return { prices: await fetchFromDefiLlama(), source: "defillama" };
  } catch (err) {
    console.warn("[PRICE] DefiLlama failed, trying CoinGecko:", err.message);
    return { prices: await fetchFromCoinGecko(), source: "coingecko" };
  }
}

async function fetchFromCoinGecko() {
  const ids = Object.values(COINGECKO_IDS).join(",");
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`;
  const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "mgo-gas-api (+https://chain-ops.xyz)" }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`CoinGecko API error: ${res.status}`);
  const data = await res.json();
  const prices = {};
  for (const [symbol, geckoId] of Object.entries(COINGECKO_IDS)) prices[symbol] = data[geckoId]?.usd ?? 0;
  if (!(prices.ETH > 0)) throw new Error("CoinGecko returned no ETH price");
  return prices;
}

async function refresh() {
  try {
    const { prices, source } = await fetchPrices();
    return { prices, fetchedAt: Date.now(), source };
  } catch (err) {
    if (cachedPrices) { console.warn("[PRICE] CoinGecko failed, using instance stale copy:", err.message); return { prices: cachedPrices, fetchedAt: lastFetchedAt, source: "stale-instance" }; }
    throw err;
  }
}

// Returns { ETH, BNB, POL, AVAX, HYPE } in USD. Throws only if nothing (fresh or stale) is available.
async function getTokenPrices() {
  if (cachedPrices && Date.now() - lastFetchedAt < CACHE_TTL_MS) return cachedPrices;
  if (!fetchPromise) {
    fetchPromise = refresh()
      .then((entry) => { cachedPrices = entry.prices; lastFetchedAt = entry.fetchedAt; return entry.prices; })
      .finally(() => { fetchPromise = null; });
  }
  return fetchPromise;
}

// Same as above but with metadata, for the public /prices endpoint.
async function getTokenPricesDetailed() {
  const prices = await getTokenPrices();
  return { prices, fetchedAt: new Date(lastFetchedAt).toISOString(), ageSec: Math.round((Date.now() - lastFetchedAt) / 1000) };
}

const CHAIN_NATIVE_TOKEN = {
  Ethereum: "ETH", Base: "ETH", Arbitrum: "ETH", Optimism: "ETH",
  "BNB Chain": "BNB", Polygon: "POL", Avalanche: "AVAX", "zkSync Era": "ETH", Hyperliquid: "HYPE",
};

function nativeTokenForChain(chainName) {
  return CHAIN_NATIVE_TOKEN[chainName] || "ETH";
}

module.exports = { getTokenPrices, getTokenPricesDetailed, nativeTokenForChain, CHAIN_NATIVE_TOKEN };

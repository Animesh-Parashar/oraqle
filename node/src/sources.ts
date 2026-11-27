/**
 * Public price sources (no API keys). ETH-USD and BTC-USD.
 * USDT-quoted pairs (Binance, OKX, Bybit) are used as a USD proxy (USDT ~ 1 USD; documented).
 *
 * Independence: reporter i reads the 3 sources SUBSETS[i] = {i, i+2, i+4} mod 7, takes their median.
 * If fewer than MIN_SOURCES of its own subset answer, it tops up from the other sources (in order)
 * and flags `fallback: true` in its observation.
 */
import { PRICE_DECIMALS, type FeedName } from "./config.js";

export const SOURCE_NAMES = ["binance", "coinbase", "kraken", "okx", "bybit", "bitstamp", "gemini"] as const;
export type SourceName = (typeof SOURCE_NAMES)[number];
export const MIN_SOURCES = 2;
export const SOURCE_TIMEOUT_MS = Number(process.env.ORAQLE_SOURCE_TIMEOUT_MS ?? 8000);

type Fetcher = { urls: string[]; pick: (j: any) => string | number | undefined };
const asset = (f: FeedName) => (f === "ETH/USD" ? "ETH" : "BTC");

const SOURCES: Record<SourceName, (f: FeedName) => Fetcher> = {
  binance: (f) => ({
    urls: [
      `https://api.binance.com/api/v3/ticker/price?symbol=${asset(f)}USDT`,
      `https://data-api.binance.vision/api/v3/ticker/price?symbol=${asset(f)}USDT`,
    ],
    pick: (j) => j?.price,
  }),
  coinbase: (f) => ({
    urls: [
      `https://api.exchange.coinbase.com/products/${asset(f)}-USD/ticker`,
      `https://api.coinbase.com/v2/prices/${asset(f)}-USD/spot`,
    ],
    pick: (j) => j?.price ?? j?.data?.amount,
  }),
  kraken: (f) => ({
    urls: [`https://api.kraken.com/0/public/Ticker?pair=${f === "ETH/USD" ? "XETHZUSD" : "XXBTZUSD"}`],
    pick: (j) => {
      const r = j?.result && (Object.values(j.result)[0] as { c?: string[] } | undefined);
      return r?.c?.[0];
    },
  }),
  okx: (f) => ({
    urls: [`https://www.okx.com/api/v5/market/ticker?instId=${asset(f)}-USDT`],
    pick: (j) => j?.data?.[0]?.last,
  }),
  bybit: (f) => ({
    urls: [`https://api.bybit.com/v5/market/tickers?category=spot&symbol=${asset(f)}USDT`],
    pick: (j) => j?.result?.list?.[0]?.lastPrice,
  }),
  bitstamp: (f) => ({
    urls: [`https://www.bitstamp.net/api/v2/ticker/${asset(f).toLowerCase()}usd/`],
    pick: (j) => j?.last,
  }),
  gemini: (f) => ({
    urls: [`https://api.gemini.com/v1/pubticker/${asset(f).toLowerCase()}usd`],
    pick: (j) => j?.last,
  }),
};

/** "1706.875" -> 170687500000n (8 decimals), exact decimal parsing (no float). */
export function toFixed8(v: string | number): bigint {
  const s = typeof v === "number" ? v.toFixed(PRICE_DECIMALS + 2) : v.trim();
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`bad price "${s}"`);
  const frac = (m[2] ?? "").padEnd(PRICE_DECIMALS + 1, "0");
  let n = BigInt(m[1]) * 10n ** BigInt(PRICE_DECIMALS) + BigInt(frac.slice(0, PRICE_DECIMALS));
  if (Number(frac[PRICE_DECIMALS]) >= 5) n += 1n; // round half up
  return n;
}

export const formatPrice = (p: bigint) => {
  const neg = p < 0n; const a = neg ? -p : p;
  const s = `${a / 10n ** 8n}.${(a % 10n ** 8n).toString().padStart(8, "0")}`;
  return (neg ? "-" : "") + s.replace(/0{1,6}$/, "");
};

/** Median of bigints; even count -> floor of the average of the two middles (as on chain). */
export function median(xs: bigint[]): bigint {
  if (!xs.length) throw new Error("median of empty set");
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
}

export const subsetFor = (i: number): SourceName[] =>
  [i, i + 2, i + 4].map((k) => SOURCE_NAMES[((k % 7) + 7) % 7]);

export interface Quote { source: SourceName; price: bigint; url: string; ms: number }
export interface QuoteError { source: SourceName; error: string }

async function getJson(url: string, timeoutMs: number): Promise<unknown> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: "application/json", "user-agent": "oraqle-reporter/0.1" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

export async function fetchQuote(source: SourceName, feed: FeedName, timeoutMs = SOURCE_TIMEOUT_MS): Promise<Quote> {
  const f = SOURCES[source](feed);
  let lastErr: unknown;
  for (const url of f.urls) {
    const t0 = Date.now();
    try {
      const raw = f.pick(await getJson(url, timeoutMs));
      if (raw === undefined || raw === null) throw new Error("no price in response");
      const price = toFixed8(raw);
      if (price <= 0n) throw new Error("non-positive price");
      return { source, price, url, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = e;
    }
  }
  const msg = lastErr instanceof Error ? (lastErr.name === "AbortError" ? "timeout" : lastErr.message) : String(lastErr);
  throw new Error(`${source}: ${msg}`);
}

export interface Aggregated {
  feed: FeedName;
  price: bigint;
  quotes: Quote[];
  errors: QuoteError[];
  subset: SourceName[];
  fallback: boolean;
}

/** Reporter i's price: median of its own 3 sources (topping up from others if < MIN_SOURCES answer). */
export async function reporterPrice(i: number, feed: FeedName, opts: { timeoutMs?: number; fetchQuoteImpl?: typeof fetchQuote } = {}): Promise<Aggregated> {
  const fq = opts.fetchQuoteImpl ?? fetchQuote;
  const subset = subsetFor(i);
  const quotes: Quote[] = [];
  const errors: QuoteError[] = [];
  const run = async (names: SourceName[]) => {
    const rs = await Promise.allSettled(names.map((s) => fq(s, feed, opts.timeoutMs)));
    rs.forEach((r, k) => (r.status === "fulfilled" ? quotes.push(r.value) : errors.push({ source: names[k], error: String((r.reason as Error)?.message ?? r.reason) })));
  };
  await run(subset);
  let fallback = false;
  if (quotes.length < MIN_SOURCES) {
    fallback = true;
    for (const s of SOURCE_NAMES.filter((n) => !subset.includes(n))) {
      await run([s]);
      if (quotes.length >= MIN_SOURCES) break;
    }
  }
  if (quotes.length < MIN_SOURCES) throw new Error(`reporter ${i} ${feed}: only ${quotes.length} sources answered (${errors.map((e) => e.error).join("; ")})`);
  return { feed, price: median(quotes.map((q) => q.price)), quotes, errors, subset, fallback };
}

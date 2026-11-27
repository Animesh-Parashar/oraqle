import { keccak256, toBytes, type Hex } from "viem";

const env = import.meta.env;

export const RPC_URL: string = env.VITE_RPC_URL || "https://evm-testnet.qore.host";
export const EXPLORER_URL: string = (env.VITE_EXPLORER_URL || "https://explore.qore.network").replace(/\/$/, "");
export const CHAIN_ID = 9800;
export const LOG_LOOKBACK = BigInt(env.VITE_LOG_LOOKBACK || 100000);
export const LOG_CHUNK = 9_999n; // eth_getLogs max range is 10k blocks
export const POLL_MS = 6000;

export const PQC_VERIFY = "0x0000000000000000000000000000000000000a01" as const;
export const PQC_KEY_STATUS = "0x0000000000000000000000000000000000000a02" as const;

export const ML_DSA_87 = { name: "ML-DSA-87", algorithmId: 1, pubkeyBytes: 2592, sigBytes: 4627, secretKeyBytes: 4896 };
export const ECDSA = { name: "ECDSA secp256k1", pubkeyBytes: 33, sigBytes: 65 };

export const PRICE_DECIMALS = 8;

export const FEEDS = [
  { key: "ETH/USD", base: "ETH", id: keccak256(toBytes("ETH/USD")) as Hex },
  { key: "BTC/USD", base: "BTC", id: keccak256(toBytes("BTC/USD")) as Hex },
] as const;
export type FeedKey = (typeof FEEDS)[number]["key"];
export const feedById = (id: string) => FEEDS.find((f) => f.id.toLowerCase() === id.toLowerCase());
export const feedByKey = (k: string) => FEEDS.find((f) => f.key.toLowerCase() === k.toLowerCase().replace("-", "/"));

export const TOKENS = {
  fETH: { address: "0x02292293c13880a26242690eb70a0e42B8E91c28" as const, decimals: 18 },
  fBTC: { address: "0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A" as const, decimals: 8 },
  fUSD: { address: "0x97143B771D34ddb9130b807b135Ae675A5a963CA" as const, decimals: 6 },
};

export const txUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const addrUrl = (a: string) => `${EXPLORER_URL}/address/${a}`;

/** ?demo=1 either before the hash or inside the hash route. */
export function demoRequested(): boolean | null {
  const read = (s: string) => new URLSearchParams(s).get("demo");
  const h = window.location.hash.includes("?") ? window.location.hash.slice(window.location.hash.indexOf("?")) : "";
  const v = read(window.location.search) ?? read(h) ?? (env.VITE_DEMO === "1" ? "1" : null);
  if (v === null) return null;
  return v !== "0" && v !== "false";
}

/**
 * Runtime configuration. Everything network-facing is env-configurable:
 *   ORAQLE_REST   Cosmos REST (LCD)          default https://api-testnet.qore.host
 *   ORAQLE_RPC    Tendermint RPC (broadcast) default https://rpc-testnet.qore.host
 *   ORAQLE_EVM    EVM JSON-RPC               default https://evm-testnet.qore.host
 *   ORAQLE_REST_FALLBACK  read-only LCD proxy used when ORAQLE_REST fails
 *                 default https://explore.qore.network/api/lcd (needs Cookie qore-network=testnet)
 *   ORAQLE_MNEMONIC        the demo mnemonic (all roles are HD indexes of it)
 *   ORAQLE_DEPLOYMENTS     path to deployments JSON (default: first of ../deployments/diana.json,
 *                          ../contracts/deployments/diana.json)
 *   ORAQLE_ORACLE / ORAQLE_CLASSIC  override aggregator addresses
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { defineChain, keccak256, toBytes, type Address, type Hex } from "viem";

export const NODE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_DIR = resolve(NODE_DIR, "..");
loadDotenv({ path: resolve(NODE_DIR, ".env"), quiet: true } as never);

const env = (k: string, d: string) => (process.env[k]?.trim() || d);

export const COSMOS_CHAIN_ID = env("ORAQLE_COSMOS_CHAIN_ID", "qorechain-diana");
export const EVM_CHAIN_ID = Number(env("ORAQLE_EVM_CHAIN_ID", "9800"));
export const REST = env("ORAQLE_REST", "https://api-testnet.qore.host").replace(/\/+$/, "");
export const RPC = env("ORAQLE_RPC", "https://rpc-testnet.qore.host").replace(/\/+$/, "");
export const EVM_RPC = env("ORAQLE_EVM", "https://evm-testnet.qore.host");
export const REST_FALLBACK = env("ORAQLE_REST_FALLBACK", "https://explore.qore.network/api/lcd").replace(/\/+$/, "");
export const REST_FALLBACK_COOKIE = env("ORAQLE_REST_FALLBACK_COOKIE", "qore-network=testnet");
export const EXPLORER_TX = env("ORAQLE_EXPLORER_TX", "https://explore.qore.network/tx/");
export const DATA_DIR = resolve(NODE_DIR, env("ORAQLE_DATA_DIR", "data"));

export const diana = defineChain({
  id: EVM_CHAIN_ID,
  name: "QoreChain Testnet (diana)",
  nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
  rpcUrls: { default: { http: [EVM_RPC] } },
  blockExplorers: { default: { name: "Qore Explorer", url: "https://explore.qore.network" } },
});

/** Native-lane fee for hybrid txs (they are large: ~7.5 KB of PQ material). 0.125 uqor/gas. */
export const NATIVE_GAS_LIMIT = BigInt(env("ORAQLE_NATIVE_GAS", "800000"));
export const NATIVE_GAS_PRICE_UQOR = Number(env("ORAQLE_NATIVE_GAS_PRICE", "0.15")); // uqor per gas
export function nativeFee(gas: bigint = NATIVE_GAS_LIMIT) {
  const amount = BigInt(Math.ceil(Number(gas) * NATIVE_GAS_PRICE_UQOR));
  return { amount: [{ denom: "uqor", amount: amount.toString() }], gas: gas.toString() };
}

/** EVM gas for `transmit`: 5 obs x (4627-B sig) calldata + 5 pqcVerify; generous cap. */
export const TRANSMIT_GAS = BigInt(env("ORAQLE_TRANSMIT_GAS", "6000000"));
/** Fee cap per gas in wei (fallback when eth_gasPrice is unavailable): 250 gwei. */
export const MAX_FEE_CAP_WEI = BigInt(env("ORAQLE_MAX_FEE_WEI", "250000000000"));

// ---- feeds -----------------------------------------------------------------
export const FEEDS = ["ETH/USD", "BTC/USD"] as const;
export type FeedName = (typeof FEEDS)[number];
export const feedId = (name: string): Hex => keccak256(toBytes(name));
export const FEED_IDS: Record<FeedName, Hex> = {
  "ETH/USD": feedId("ETH/USD"),
  "BTC/USD": feedId("BTC/USD"),
};
export function feedName(id: Hex): FeedName | undefined {
  return FEEDS.find((f) => FEED_IDS[f].toLowerCase() === id.toLowerCase());
}
export const PRICE_DECIMALS = 8;

// ---- oracle runtime knobs -----------------------------------------------------
/** Off-chain heartbeat. 55 min: cheap (~100 QOR/day faucet) yet under QVault maxStale (3600 s). */
export const HEARTBEAT_S = Number(env("ORAQLE_HEARTBEAT", "3300"));
export const DEVIATION_BPS = Number(env("ORAQLE_DEVIATION_BPS", "50")); // 0.5 %
export const POLL_S = Number(env("ORAQLE_POLL", "20"));
export const THRESHOLD = Number(env("ORAQLE_THRESHOLD", "3"));
export const REPORTER_BASE_PORT = Number(env("ORAQLE_REPORTER_BASE_PORT", "7000"));
export const reporterPort = (i: number) => REPORTER_BASE_PORT + i * 10; // 7000, 7010, ... ("70i0")
export const REPORTER_URLS = (process.env.ORAQLE_REPORTER_URLS?.split(",").map((s) => s.trim()).filter(Boolean)) ??
  [0, 1, 2, 3, 4].map((i) => `http://127.0.0.1:${reporterPort(i)}`);

// ---- deployments ---------------------------------------------------------------
export interface Deployments {
  chainId?: number;
  OraqleAggregator?: Address;
  ClassicAggregator?: Address;
  [k: string]: unknown;
}

export function deploymentsPath(): string | undefined {
  const cands = [
    process.env.ORAQLE_DEPLOYMENTS,
    resolve(REPO_DIR, "deployments/diana.json"),
    resolve(REPO_DIR, "contracts/deployments/diana.json"),
  ].filter(Boolean) as string[];
  return cands.find((p) => existsSync(p));
}

/** Reads deployments JSON. Accepts flat `{OraqleAggregator: "0x.."}` or `{contracts: {...}}`. */
export function loadDeployments(): Deployments {
  const p = deploymentsPath();
  let d: Record<string, unknown> = {};
  if (p) {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    d = { ...raw, ...((raw.contracts as Record<string, unknown>) ?? {}), ...((raw.addresses as Record<string, unknown>) ?? {}) };
    for (const [k, v] of Object.entries(d)) if (v && typeof v === "object" && "address" in (v as object)) d[k] = (v as { address: string }).address;
  }
  // contracts/scripts/deploy.ts writes camelCase labels: oraqleAggregator, classicAggregator, vault,
  // classicVault, qusd, classicQusd, collateral, nativeMirror.
  const alias: Record<string, string> = { oraqleAggregator: "OraqleAggregator", classicAggregator: "ClassicAggregator", vault: "QVault", classicVault: "QVaultClassic" };
  for (const [from, to] of Object.entries(alias)) if (d[from] && !d[to]) d[to] = d[from];
  if (process.env.ORAQLE_ORACLE) d.OraqleAggregator = process.env.ORAQLE_ORACLE;
  if (process.env.ORAQLE_CLASSIC) d.ClassicAggregator = process.env.ORAQLE_CLASSIC;
  return d as Deployments;
}

export function requireAddr(d: Deployments, key: string): Address {
  const a = d[key];
  if (typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a)) {
    throw new Error(`${key} address unknown: deploy contracts (deployments/diana.json) or set env ORAQLE_${key === "OraqleAggregator" ? "ORACLE" : "CLASSIC"}`);
  }
  return a as Address;
}

export function requireMnemonic(): string {
  const m = process.env.ORAQLE_MNEMONIC?.trim();
  if (!m) throw new Error("Set ORAQLE_MNEMONIC in node/.env (see .env.example; `npm run accounts -- --new` makes one)");
  return m;
}

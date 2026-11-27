// Contract addresses. The app fetches public/deployments/diana.json at runtime
// (copied from contracts/deployments by scripts/sync-deployments.mjs). Until then the
// placeholders below (all zero) apply and the app runs in DEMO mode.
import { getAddress, isAddress, zeroAddress, type Address } from "viem";

export interface Deployments {
  network: string;
  chainId: number;
  startBlock?: bigint;
  oraqle: Address;
  classic: Address;
  vault: Address;
  vaultClassic: Address;
  qusd: Address;
  qusdClassic: Address;
  mirror?: Address;
  /** optional labelled addresses (e.g. alice, bob, attacker) */
  labels: Record<string, string>;
  reporters: Address[];
  council: Address[];
  source: "placeholder" | "diana.json";
}

export const PLACEHOLDER: Deployments = {
  network: "qorechain-diana",
  chainId: 9800,
  oraqle: zeroAddress,
  classic: zeroAddress,
  vault: zeroAddress,
  vaultClassic: zeroAddress,
  qusd: zeroAddress,
  qusdClassic: zeroAddress,
  labels: {},
  reporters: [],
  council: [],
  source: "placeholder",
};

export let DEPLOYMENTS: Deployments = PLACEHOLDER;

type J = Record<string, unknown>;
const asAddr = (v: unknown): Address | undefined => {
  if (typeof v === "string" && isAddress(v)) return getAddress(v);
  if (v && typeof v === "object" && "address" in (v as J)) return asAddr((v as J).address);
  return undefined;
};

/** Flatten every name → address pair we can find (top level, contracts, addresses, accounts...). */
function collect(j: J, out: Map<string, Address>, prefix = "") {
  for (const [k, v] of Object.entries(j)) {
    const a = asAddr(v);
    if (a) out.set((prefix + k).toLowerCase(), a);
    else if (v && typeof v === "object" && !Array.isArray(v)) collect(v as J, out, `${prefix}${k}.`);
  }
}

export function normalizeDeployments(j: J): Deployments {
  const m = new Map<string, Address>();
  collect(j, m);
  const entries = [...m.entries()].map(([k, a]) => [k.split(".").pop()!, k, a] as const);
  const find = (re: RegExp, not?: RegExp) => entries.find(([leaf, full]) => re.test(leaf) && !(not && not.test(full)))?.[2] ?? zeroAddress;
  const list = (k: string): Address[] => {
    const raw = (j[k] ?? (j.roles as J | undefined)?.[k] ?? (j.accounts as J | undefined)?.[k]) as unknown;
    return Array.isArray(raw) ? raw.map(asAddr).filter((x): x is Address => !!x) : [];
  };
  const labels: Record<string, string> = {};
  for (const [leaf, , a] of entries) labels[a.toLowerCase()] = leaf;
  // contracts/scripts/deploy.ts records { address, txHash, block } per contract: scan from the earliest.
  const blocks = Object.values((j.contracts as J | undefined) ?? {})
    .map((c) => (c && typeof c === "object" ? Number((c as J).block) : NaN))
    .filter((n) => Number.isFinite(n) && n > 0);
  const sb = j.startBlock ?? j.deployBlock ?? j.blockNumber ?? (blocks.length ? Math.min(...blocks) : undefined);
  return {
    network: String(j.network ?? "qorechain-diana"),
    chainId: Number(j.chainId ?? 9800),
    startBlock: sb !== undefined && sb !== null && !isNaN(Number(sb)) ? BigInt(sb as string) : undefined,
    oraqle: find(/^(oraqle.*aggregator|oraqle|aggregator|oraqleaggregator)$/i, /classic/),
    classic: find(/classic.*aggregator|^classic$|classicaggregator/i),
    vault: find(/^(q?vault|oraqlevault|qvaultoraqle)$/i, /classic/),
    vaultClassic: find(/(classic.*vault|vault.*classic)/i),
    qusd: find(/^q?usd$|^qusd(oraqle)?$/i, /classic/),
    qusdClassic: find(/(classic.*usd|qusd.*classic)/i),
    mirror: find(/mirror/i),
    labels,
    reporters: list("reporters"),
    council: list("council"),
    source: "diana.json",
  };
}

export async function loadDeployments(base: string): Promise<Deployments> {
  try {
    const r = await fetch(`${base}deployments/diana.json`, { cache: "no-cache" });
    if (r.ok && (r.headers.get("content-type") ?? "").includes("json")) DEPLOYMENTS = normalizeDeployments(await r.json());
  } catch {
    /* placeholder */
  }
  return DEPLOYMENTS;
}

export const isLive = (d: Deployments) => d.oraqle !== zeroAddress;

// LIVE data source: everything read straight from the QoreChain EVM JSON-RPC
// (eth_call + paginated eth_getLogs). No indexer, no backend.
import {
  createPublicClient, decodeEventLog, decodeFunctionData, http, keccak256, zeroAddress,
  type Abi, type Address, type Hex, type Log,
} from "viem";
import { ABIS, ERC20_ABI, PQC_KEY_STATUS_ABI, abiSource } from "../abi";
import { CHAIN_ID, FEEDS, LOG_CHUNK, LOG_LOOKBACK, PQC_KEY_STATUS, RPC_URL, TOKENS, feedById, type FeedKey } from "../config";
import { DEPLOYMENTS } from "../deployments";
import { toQor } from "../lib/bech32";
import { observationMessage } from "../lib/obs";
import { normalizeAttackLog } from "./attackLog";
import type { AggMeta, DataSource, FeedState, KeyStatus, Liquidation, Member, Observation, Position, RoundDetail, RoundInfo, TwinSide, VaultState } from "./types";

export const client = createPublicClient({
  chain: { id: CHAIN_ID, name: "QoreChain Diana", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: { default: { http: [RPC_URL] } } },
  transport: http(RPC_URL, { retryCount: 2, timeout: 20_000 }),
});

const D = () => DEPLOYMENTS;
const nz = (a?: Address) => !!a && a !== zeroAddress;

async function read<T>(address: Address, abi: Abi, functionName: string, args: unknown[] = []): Promise<T | null> {
  if (!nz(address)) return null;
  try {
    return (await client.readContract({ address, abi, functionName, args } as never)) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- events
export interface Ev { address: Address; eventName: string; args: Record<string, unknown>; txHash: Hex; blockNumber: bigint; logIndex: number; }

function abiFor(addr: Address): Abi | null {
  const d = D();
  const a = addr.toLowerCase();
  if (a === d.oraqle.toLowerCase()) return ABIS.OraqleAggregator;
  if (a === d.classic.toLowerCase()) return ABIS.ClassicAggregator;
  if (a === d.vault.toLowerCase() || a === d.vaultClassic.toLowerCase()) return ABIS.QVault;
  return null;
}

/** Incremental, chunked (≤10k blocks) log scanner over all deployed contracts. */
class LogCache {
  events: Ev[] = [];
  from: bigint | null = null;
  to: bigint | null = null;
  latest: bigint | null = null;
  private inflight: Promise<void> | null = null;

  sync(): Promise<void> {
    if (!this.inflight) this.inflight = this.doSync().finally(() => (this.inflight = null));
    return this.inflight;
  }
  private async doSync() {
    const d = D();
    const addresses = [d.oraqle, d.classic, d.vault, d.vaultClassic].filter(nz);
    if (!addresses.length) return;
    // The public RPC is load-balanced: a node a few blocks behind the one that answered
    // eth_blockNumber rejects ranges past its own head ("invalid block range params"), so scan to
    // head - 3 and retry.
    const head = await client.getBlockNumber();
    this.latest = head;
    const latest = head > 3n ? head - 3n : head;
    let start: bigint;
    if (this.to === null) {
      start = d.startBlock ?? (latest > LOG_LOOKBACK ? latest - LOG_LOOKBACK : 0n);
      this.from = start;
    } else start = this.to + 1n;
    if (start > latest) return;
    const ranges: [bigint, bigint][] = [];
    for (let b = start; b <= latest; b += LOG_CHUNK + 1n) ranges.push([b, b + LOG_CHUNK > latest ? latest : b + LOG_CHUNK]);
    const logs: Log[] = [];
    for (let i = 0; i < ranges.length; i += 6) {
      const batch = await Promise.all(ranges.slice(i, i + 6).map(([fromBlock, toBlock]) => getLogsRetry(addresses, fromBlock, toBlock)));
      logs.push(...batch.flat());
    }
    for (const l of logs) {
      const abi = abiFor(l.address);
      if (!abi) continue;
      try {
        const ev = decodeEventLog({ abi, data: l.data, topics: l.topics, strict: false }) as unknown as { eventName: string; args: Record<string, unknown> };
        this.events.push({ address: l.address, eventName: ev.eventName, args: ev.args ?? {}, txHash: l.transactionHash!, blockNumber: l.blockNumber!, logIndex: l.logIndex! });
      } catch {
        /* unknown event for this ABI */
      }
    }
    this.to = latest;
  }
  of(addr: Address, name: string | RegExp) {
    const a = addr.toLowerCase();
    return this.events.filter((e) => e.address.toLowerCase() === a && (typeof name === "string" ? e.eventName === name : name.test(e.eventName)));
  }
}
export const logs = new LogCache();

async function getLogsRetry(address: Address[], fromBlock: bigint, toBlock: bigint): Promise<Log[]> {
  for (let attempt = 0; ; attempt++) { // a lagging backend catches up within a few seconds
    try {
      return await client.getLogs({ address, fromBlock, toBlock });
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
}

const big = (v: unknown) => (typeof v === "bigint" ? v : BigInt((v as number) ?? 0));

function roundFromEvent(e: Ev): RoundInfo | null {
  const feed = feedById(String(e.args.feedId ?? ""));
  if (!feed) return null;
  return {
    feed: feed.key, feedId: feed.id, roundId: big(e.args.roundId),
    price: big(e.args.price ?? e.args.median ?? e.args.answer),
    updatedAt: Number(e.args.updatedAt ?? 0), signerBitmap: Number(e.args.signerBitmap ?? 0),
    transmitter: e.args.transmitter as Address | undefined, txHash: e.txHash, blockNumber: e.blockNumber,
  };
}

async function latestOf(agg: Address, feedKey: FeedKey): Promise<RoundInfo | null> {
  const f = FEEDS.find((x) => x.key === feedKey)!;
  const abi = agg === D().classic ? ABIS.ClassicAggregator : ABIS.OraqleAggregator;
  const r = await read<readonly [bigint, bigint, bigint]>(agg, abi, "latestRound", [f.id]);
  if (!r || r[0] === 0n) return null;
  const ev = logs.of(agg, "RoundFinalized").map(roundFromEvent).find((x) => x && x.feed === feedKey && x.roundId === r[0]);
  return { feed: f.key, feedId: f.id, roundId: r[0], price: r[1], updatedAt: Number(r[2]), signerBitmap: ev?.signerBitmap ?? 0, txHash: ev?.txHash, transmitter: ev?.transmitter, blockNumber: ev?.blockNumber };
}

function historyOf(agg: Address, feedKey: FeedKey): RoundInfo[] {
  return logs.of(agg, "RoundFinalized").map(roundFromEvent).filter((x): x is RoundInfo => !!x && x.feed === feedKey).sort((a, b) => Number(b.roundId - a.roundId));
}

// ---------------------------------------------------------------- members
const keyCache = new Map<string, { at: number; v: KeyStatus | null }>();
export async function keyStatus(a: Address): Promise<KeyStatus | null> {
  const c = keyCache.get(a);
  if (c && Date.now() - c.at < 60_000) return c.v;
  try {
    const [registered, algorithmId, pubkey, possessionProven] = await client.readContract({ address: PQC_KEY_STATUS, abi: PQC_KEY_STATUS_ABI, functionName: "pqcKeyStatus", args: [a] });
    const v = { registered, algorithmId, pubkey, possessionProven };
    keyCache.set(a, { at: Date.now(), v });
    return v;
  } catch {
    return null;
  }
}

async function addressList(agg: Address, getter: string, indexed: string, fallback: Address[]): Promise<Address[]> {
  const all = await read<readonly Address[]>(agg, ABIS.OraqleAggregator, getter);
  if (all && all.length) return [...all];
  const out: Address[] = [];
  for (let i = 0; i < 16; i++) {
    const a = await read<Address>(agg, ABIS.OraqleAggregator, indexed, [BigInt(i)]);
    if (!a) break;
    out.push(a);
  }
  return out.length ? out : fallback;
}

async function toMember(a: Address, i: number, obsEvents: Ev[], roundTimes: Map<string, number>): Promise<Member> {
  const key = await keyStatus(a);
  const mine = obsEvents.filter((e) => String(e.args.reporter).toLowerCase() === a.toLowerCase());
  const last = mine.reduce<number | null>((m, e) => {
    const t = roundTimes.get(`${e.args.feedId}:${e.args.roundId}`) ?? null;
    return t && (!m || t > m) ? t : m;
  }, null);
  return {
    index: i, address: a, qor1: toQor(a), key,
    fingerprint: key && key.pubkey.length > 2 ? keccak256(key.pubkey) : null,
    observations: mine.length, lastSeen: last, label: D().labels[a.toLowerCase()],
  };
}

// ---------------------------------------------------------------- vaults
async function vaultState(kind: "oraqle" | "classic"): Promise<VaultState | null> {
  const d = D();
  const v = kind === "classic" ? d.vaultClassic : d.vault;
  if (!nz(v)) return null;
  const agg = kind === "classic" ? d.classic : d.oraqle;
  const qusd = (nz(kind === "classic" ? d.qusdClassic : d.qusd) ? (kind === "classic" ? d.qusdClassic : d.qusd) : await read<Address>(v, ABIS.QVault, "qusd")) ?? zeroAddress;
  const coll = (await read<Address>(v, ABIS.QVault, "collateral")) ?? TOKENS.fETH.address;
  const [mark, ref, totalCollateral, totalDebt, sym, cdec] = await Promise.all([
    latestOf(agg, "ETH/USD"), latestOf(d.oraqle, "ETH/USD"),
    read<bigint>(v, ABIS.QVault, "totalCollateral").then((x) => x ?? read<bigint>(coll, ERC20_ABI, "balanceOf", [v])),
    read<bigint>(v, ABIS.QVault, "totalDebt").then((x) => x ?? read<bigint>(qusd, ERC20_ABI, "totalSupply")),
    read<string>(qusd, ERC20_ABI, "symbol"), read<number>(coll, ERC20_ABI, "decimals"),
  ]);
  const evs = logs.of(v, /.*/);
  const skip = new Set([v, qusd, coll, zeroAddress].map((x) => x.toLowerCase()));
  const users = new Map<string, string>(); // lowercase -> as seen (events are checksummed, labels lowercase)
  const addUser = (a: string) => { if (!users.has(a.toLowerCase())) users.set(a.toLowerCase(), a); };
  for (const e of evs) for (const val of Object.values(e.args)) if (typeof val === "string" && /^0x[0-9a-fA-F]{40}$/.test(val) && !skip.has(val.toLowerCase())) addUser(val);
  for (const [a, label] of Object.entries(d.labels)) if (/alice|bob|carol|user|attacker/i.test(label)) addUser(a);
  const liquidations: Liquidation[] = evs.filter((e) => /liquidat/i.test(e.eventName)).map((e) => {
    const addrs = Object.values(e.args).filter((x): x is Address => typeof x === "string" && x.startsWith("0x"));
    const nums = Object.values(e.args).filter((x): x is bigint => typeof x === "bigint");
    return { user: (e.args.user ?? e.args.borrower ?? addrs[0]) as Address, liquidator: (e.args.liquidator ?? addrs[1]) as Address, repay: nums[0], seized: nums[1], txHash: e.txHash };
  });
  const liqSet = new Set(liquidations.map((l) => l.user?.toLowerCase()));
  const positions: Position[] = (
    await Promise.all(
      [...users.values()].map(async (u): Promise<Position | null> => {
        const p = await read<readonly [bigint, bigint, bigint]>(v, ABIS.QVault, "positionOf", [u]);
        if (!p) return null;
        return { user: u as Address, label: d.labels[u.toLowerCase()], collateral: p[0], debt: p[1], healthBps: p[2], liquidated: liqSet.has(u.toLowerCase()) };
      }),
    )
  ).filter((x): x is Position => !!x && (x.collateral > 0n || x.debt > 0n || x.liquidated));
  return {
    kind, address: v, qusdSymbol: sym ?? (kind === "classic" ? "qUSD-classic" : "qUSD"), collateralSymbol: "fETH", collateralDecimals: cdec ?? 18,
    markPrice: mark?.price ?? null, refPrice: ref?.price ?? null, totalCollateral: totalCollateral ?? 0n, totalDebt: totalDebt ?? 0n, positions, liquidations,
  };
}

// ---------------------------------------------------------------- source
export const liveSource: DataSource = {
  mode: "live",
  async meta(): Promise<AggMeta> {
    await logs.sync();
    const a = D().oraqle;
    const A = ABIS.OraqleAggregator;
    const [threshold, superThreshold, councilThreshold, govNonce, paused, reps, council] = await Promise.all([
      read<number>(a, A, "threshold"), read<number>(a, A, "superThreshold"), read<number>(a, A, "councilThreshold"),
      read<bigint>(a, A, "govNonce"), read<boolean>(a, A, "paused"),
      addressList(a, "getReporters", "reporters", D().reporters), addressList(a, "getCouncil", "council", D().council),
    ]);
    return { address: a, threshold, superThreshold, councilThreshold, govNonce, paused, reportersCount: reps.length, councilSize: council.length, abi: abiSource.OraqleAggregator, latestBlock: logs.latest, scannedFrom: logs.from };
  },
  async feeds(): Promise<FeedState[]> {
    await logs.sync();
    const a = D().oraqle;
    return Promise.all(
      FEEDS.map(async (f) => {
        const history = historyOf(a, f.key);
        const latest = (await latestOf(a, f.key)) ?? history[0] ?? null;
        if (latest && history[0]?.roundId !== latest.roundId && !history.find((h) => h.roundId === latest.roundId)) history.unshift(latest);
        return { key: f.key, feedId: f.id, latest, history };
      }),
    );
  },
  async members() {
    await logs.sync();
    const a = D().oraqle;
    const [reps, council] = await Promise.all([addressList(a, "getReporters", "reporters", D().reporters), addressList(a, "getCouncil", "council", D().council)]);
    const obs = logs.of(a, "ObservationAccepted");
    const times = new Map<string, number>();
    for (const e of logs.of(a, "RoundFinalized")) times.set(`${e.args.feedId}:${e.args.roundId}`, Number(e.args.updatedAt));
    return {
      reporters: await Promise.all(reps.map((r, i) => toMember(r, i, obs, times))),
      council: await Promise.all(council.map((c, i) => toMember(c, i, [], times))),
    };
  },
  async round(feedKey, roundId): Promise<RoundDetail> {
    await logs.sync();
    const d = D();
    const agg = d.oraqle;
    const f = FEEDS.find((x) => x.key === feedKey)!;
    let target = roundId === "latest" ? (await latestOf(agg, feedKey))?.roundId : roundId;
    if (!target) throw new Error("No rounds finalized on this feed yet");
    const ev = historyOf(agg, feedKey).find((r) => r.roundId === target);
    let round: RoundInfo | null = ev ?? null;
    if (!round) {
      const g = await read<{ roundId: bigint; price: bigint; updatedAt: bigint; signerBitmap: number }>(agg, ABIS.OraqleAggregator, "getRound", [f.id, target]);
      if (!g || !g.updatedAt) throw new Error(`Round ${target} not found`);
      round = { feed: feedKey, feedId: f.id, roundId: target, price: g.price, updatedAt: Number(g.updatedAt), signerBitmap: Number(g.signerBitmap) };
    }
    if (!round.txHash) return { round, aggregator: agg, calldataBytes: 0, observations: [], note: "This round's transaction is older than the scanned block range, so its calldata can't be located." };
    const [tx, receipt] = await Promise.all([client.getTransaction({ hash: round.txHash }), client.getTransactionReceipt({ hash: round.txHash }).catch(() => null)]);
    const decoded = decodeFunctionData({ abi: ABIS.OraqleAggregator, data: tx.input });
    if (decoded.functionName !== "transmit") throw new Error(`Tx calls ${decoded.functionName}, not transmit`);
    const obsArr = (decoded.args as unknown as [Hex, bigint, { reporterIndex: number; price: bigint; observedAt: bigint; signature: Hex }[]])[2];
    // ObservationAccepted events in the same tx give the reporter address for each index at that time
    const accepted = logs.of(agg, "ObservationAccepted").filter((e) => e.txHash === round!.txHash).sort((a, b) => a.logIndex - b.logIndex);
    const current = accepted.length === obsArr.length ? null : await addressList(agg, "getReporters", "reporters", d.reporters);
    const observations: Observation[] = await Promise.all(
      obsArr.map(async (o, i) => {
        const reporter = (accepted.length === obsArr.length ? (accepted[i].args.reporter as Address) : current?.[o.reporterIndex]) ?? zeroAddress;
        const message = observationMessage(agg, f.id, target!, o.price, o.observedAt);
        const [key, contractMessage] = await Promise.all([
          nz(reporter) ? keyStatus(reporter) : Promise.resolve(null),
          read<Hex>(agg, ABIS.OraqleAggregator, "observationMessage", [f.id, target, o.price, o.observedAt]),
        ]);
        return { reporterIndex: Number(o.reporterIndex), reporter, price: o.price, observedAt: o.observedAt, signature: o.signature, key, message, contractMessage };
      }),
    );
    return { round, aggregator: agg, txHash: round.txHash, calldataBytes: (tx.input.length - 2) / 2, gasUsed: receipt?.gasUsed, observations };
  },
  async twin() {
    await logs.sync();
    const d = D();
    const side = async (kind: "classic" | "oraqle"): Promise<TwinSide> => {
      const agg = kind === "classic" ? d.classic : d.oraqle;
      const history = historyOf(agg, "ETH/USD").slice(0, 60).reverse().map((r) => ({ roundId: r.roundId, price: r.price, t: r.updatedAt }));
      return { kind, address: agg, latest: nz(agg) ? await latestOf(agg, "ETH/USD") : null, history, vault: await vaultState(kind) };
    };
    const [classic, oraqle] = await Promise.all([side("classic"), side("oraqle")]);
    return { classic, oraqle };
  },
  async vault(kind) {
    await logs.sync();
    return vaultState(kind);
  },
  async attackLog() {
    try {
      const r = await fetch(`${import.meta.env.BASE_URL}deployments/attack-log.json`, { cache: "no-cache" });
      if (!r.ok || !(r.headers.get("content-type") ?? "").includes("json")) return null;
      return normalizeAttackLog(await r.json());
    } catch {
      return null;
    }
  },
};

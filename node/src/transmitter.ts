/**
 * Oraqle transmitter (permissionless role; pays gas). Loop:
 *   for each feed: read latest round on chain; poll reporters' unsigned /price;
 *   if heartbeat elapsed OR |median - onchain| >= DEVIATION_BPS OR no round yet:
 *     collect signed observations for round latest+1 from ALL reporters (need >= threshold),
 *     verify each ML-DSA-87 sig locally against the reporter's ON-CHAIN key (pqcKeyStatus),
 *     transmit to OraqleAggregator, then the same prices (secp256k1 sigs) to ClassicAggregator.
 * Keeps a scoped EVM window allowed_targets=[OraqleAggregator, ClassicAggregator] alive; on a
 * window refusal ("Missing or invalid parameters") it re-opens the window and retries once.
 */
import type { Address, Hex } from "viem";
import {
  DEVIATION_BPS, EVM_CHAIN_ID, EXPLORER_TX, FEEDS, FEED_IDS, HEARTBEAT_S, POLL_S, REPORTER_URLS, THRESHOLD,
  loadDeployments, requireAddr, type FeedName,
} from "./config.js";
import { role, type Role } from "./accounts.js";
import { CLASSIC_ABI, ORAQLE_ABI } from "./abi.js";
import { feePlan, publicClient, sendContract, pqcKeyStatusEvm, type SendResult } from "./evm.js";
import { mldsaVerify, observationMessage, recoverClassic } from "./message.js";
import { formatPrice, median } from "./sources.js";
import { ensureWindow } from "./window.js";
import type { SignedObservation } from "./reporter.js";
import { sleep } from "./chain.js";

export interface OnchainRound { roundId: bigint; price: bigint; updatedAt: bigint }

/** Pure decision: should we start a new round? */
export function decide(p: { latest: OnchainRound; refPrice?: bigint; now: number; heartbeatS: number; deviationBps: number }):
  { go: boolean; why: string } {
  if (p.latest.roundId === 0n) return { go: true, why: "bootstrap (no round yet)" };
  const age = p.now - Number(p.latest.updatedAt);
  if (age >= p.heartbeatS) return { go: true, why: `heartbeat (${age}s >= ${p.heartbeatS}s)` };
  if (p.refPrice !== undefined && p.latest.price > 0n) {
    const diff = p.refPrice > p.latest.price ? p.refPrice - p.latest.price : p.latest.price - p.refPrice;
    const bps = (diff * 10_000n) / p.latest.price;
    if (bps >= BigInt(p.deviationBps)) return { go: true, why: `deviation ${bps} bps >= ${p.deviationBps}` };
  }
  return { go: false, why: `fresh (${age}s old)` };
}

export interface ObservationTuple { reporterIndex: number; price: bigint; observedAt: bigint; signature: Hex }

/** Sort by contract index, dedupe, cap to 16 — the shape `transmit` wants. */
export function buildObservations(items: { index: number; price: bigint; observedAt: bigint; signature: Hex }[]): ObservationTuple[] {
  const seen = new Set<number>();
  return items
    .filter((x) => (seen.has(x.index) ? false : (seen.add(x.index), true)))
    .sort((a, b) => a.index - b.index)
    .slice(0, 16)
    .map((x) => ({ reporterIndex: x.index, price: x.price, observedAt: x.observedAt, signature: x.signature }));
}

async function getJson<T>(url: string, ms = 15000): Promise<T> {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  const j = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j;
}

export interface TransmitterOpts { dryRun?: boolean; once?: boolean; /** stop after N rounds transmitted (Oraqle) */ rounds?: number; noClassic?: boolean; log?: (s: string) => void; reporterUrls?: string[] }

export class Transmitter {
  private me!: Role;
  private oracle!: Address;
  private classic?: Address;
  private keyCache = new Map<string, { pk: Hex; at: number }>();
  private log: (s: string) => void;
  constructor(private o: TransmitterOpts = {}) { this.log = (s) => (o.log ?? console.log)(`[TX] ${s}`); }

  async init() {
    const d = loadDeployments();
    this.oracle = requireAddr(d, "OraqleAggregator");
    this.classic = this.o.noClassic ? undefined : (d.ClassicAggregator as Address | undefined);
    this.me = await role("transmitter");
    this.log(`transmitter ${this.me.acc.evm} (${this.me.acc.cosmos}); oracle ${this.oracle}; classic ${this.classic ?? "-"}`);
    return this;
  }

  private targets() { return [this.oracle, ...(this.classic ? [this.classic] : [])]; }

  async ensureWindow() {
    const r = await ensureWindow(this.me.acc, { targets: this.targets(), minTxs: 4n, dryRun: this.o.dryRun, log: this.log });
    if (r.opened) this.log(`window opened ${r.hash ? EXPLORER_TX + r.hash : ""}`);
    return r.window;
  }

  async latest(addr: Address, abi: typeof ORAQLE_ABI | typeof CLASSIC_ABI, feed: FeedName): Promise<OnchainRound> {
    const [roundId, price, updatedAt] = (await publicClient.readContract({ address: addr, abi, functionName: "latestRound", args: [FEED_IDS[feed]] } as never)) as readonly [bigint, bigint, bigint];
    return { roundId, price, updatedAt };
  }

  private async reporterAddrs(): Promise<Address[]> {
    try {
      return (await publicClient.readContract({ address: this.oracle, abi: ORAQLE_ABI, functionName: "getReporters" })) as Address[];
    } catch {
      const out: Address[] = [];
      for (let i = 0; i < 16; i++) {
        try { out.push((await publicClient.readContract({ address: this.oracle, abi: ORAQLE_ABI, functionName: "reporters", args: [BigInt(i)] })) as Address); } catch { break; }
      }
      return out;
    }
  }

  private async onchainKey(addr: Address): Promise<Hex | undefined> {
    const c = this.keyCache.get(addr.toLowerCase());
    if (c && Date.now() - c.at < 600_000) return c.pk;
    const s = await pqcKeyStatusEvm(addr);
    if (!s.registered || !s.possessionProven || s.algorithmId !== 1) return undefined;
    this.keyCache.set(addr.toLowerCase(), { pk: s.pubkey, at: Date.now() });
    return s.pubkey;
  }

  async threshold(): Promise<number> {
    try { return Number(await publicClient.readContract({ address: this.oracle, abi: ORAQLE_ABI, functionName: "threshold" })); } catch { return THRESHOLD; }
  }

  /** Rounds successfully transmitted to OraqleAggregator by this process. */
  transmitted = 0;

  /** One pass over all feeds. */
  async tick(force = false): Promise<void> {
    const urls = this.o.reporterUrls ?? REPORTER_URLS;
    for (const feed of FEEDS) {
      try {
        const latest = await this.latest(this.oracle, ORAQLE_ABI, feed);
        const prices = (await Promise.allSettled(urls.map((u) => getJson<{ price: string }>(`${u}/price?feed=${encodeURIComponent(feed)}`))))
          .flatMap((r) => (r.status === "fulfilled" ? [BigInt(r.value.price)] : []));
        const ref = prices.length ? median(prices) : undefined;
        const d = force ? { go: true, why: "forced" } : decide({ latest, refPrice: ref, now: Math.floor(Date.now() / 1000), heartbeatS: HEARTBEAT_S, deviationBps: DEVIATION_BPS });
        if (!d.go) { this.log(`${feed}: r${latest.roundId} ${formatPrice(latest.price)} ${d.why}; ref ${ref ? formatPrice(ref) : "?"}`); continue; }
        this.log(`${feed}: new round ${latest.roundId + 1n} — ${d.why}`);
        const r = await this.runRound(feed, latest.roundId + 1n);
        if (r.oraqle?.ok && r.oraqle.hash) this.transmitted++;
        if (this.o.rounds && this.transmitted >= this.o.rounds) return;
      } catch (e) {
        this.log(`${feed}: error ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  async collect(feed: FeedName, roundId: bigint, classicRound?: bigint) {
    const urls = this.o.reporterUrls ?? REPORTER_URLS;
    const addrs = await this.reporterAddrs();
    const q = `feed=${encodeURIComponent(feed)}&round=${roundId}${classicRound !== undefined ? `&classicRound=${classicRound}` : ""}`;
    const res = await Promise.allSettled(urls.map((u) => getJson<SignedObservation>(`${u}/observation?${q}`)));
    const good: (SignedObservation & { index: number })[] = [];
    for (const [k, r] of res.entries()) {
      if (r.status !== "fulfilled") { this.log(`  reporter@${urls[k]}: ${(r.reason as Error).message}`); continue; }
      const ob = r.value;
      const index = addrs.findIndex((a) => a.toLowerCase() === ob.reporter.toLowerCase());
      if (index < 0) { this.log(`  ${ob.reporter} is not a registered reporter on chain — skipped`); continue; }
      // Local pre-verification against the reporter's ON-CHAIN key and the exact message bytes.
      const msg = observationMessage({ chainId: EVM_CHAIN_ID, aggregator: this.oracle, feedId: FEED_IDS[feed], roundId, price: BigInt(ob.price), observedAt: BigInt(ob.observedAt) });
      const pk = await this.onchainKey(ob.reporter);
      if (!pk) { this.log(`  R@${index} key not registered/proven on chain — skipped`); continue; }
      if (!mldsaVerify(pk, msg, ob.signature)) { this.log(`  R@${index} ML-DSA-87 signature does NOT verify — skipped`); continue; }
      good.push({ ...ob, index });
    }
    return good;
  }

  async runRound(feed: FeedName, roundId: bigint): Promise<{ oraqle?: SendResult; classic?: SendResult }> {
    const th = await this.threshold();
    let classicRound: bigint | undefined;
    if (this.classic) classicRound = (await this.latest(this.classic, CLASSIC_ABI, feed)).roundId + 1n;
    const good = await this.collect(feed, roundId, classicRound);
    if (good.length < th) { this.log(`  only ${good.length}/${th} valid observations — round skipped`); return {}; }
    const obs = buildObservations(good.map((g) => ({ index: g.index, price: BigInt(g.price), observedAt: BigInt(g.observedAt), signature: g.signature })));
    this.log(`  ${obs.length} obs: ${good.map((g) => `R${g.index}=${g.priceHuman}`).join(" ")}  median ${formatPrice(median(obs.map((x) => x.price)))}`);

    if (!this.o.dryRun) await this.ensureWindow();
    const fees = await feePlan();
    const out: { oraqle?: SendResult; classic?: SendResult } = {};
    out.oraqle = await this.send(this.oracle, ORAQLE_ABI, [FEED_IDS[feed], roundId, obs], fees, "Oraqle");

    if (this.classic && classicRound !== undefined) {
      const cobs: ObservationTuple[] = [];
      for (const g of good) {
        if (!g.classic) continue;
        const rec = await recoverClassic({ chainId: EVM_CHAIN_ID, aggregator: this.classic, feedId: FEED_IDS[feed], roundId: classicRound, price: BigInt(g.price), observedAt: BigInt(g.observedAt) }, g.classic.signature);
        if (rec.toLowerCase() !== g.reporter.toLowerCase()) { this.log(`  classic sig of R${g.index} recovers ${rec} — skipped`); continue; }
        cobs.push({ reporterIndex: g.index, price: BigInt(g.price), observedAt: BigInt(g.observedAt), signature: g.classic.signature });
      }
      out.classic = await this.send(this.classic, CLASSIC_ABI, [FEED_IDS[feed], classicRound, buildObservations(cobs.map((c) => ({ index: c.reporterIndex, ...c })))], fees, "Classic");
    }
    return out;
  }

  private async send(address: Address, abi: typeof ORAQLE_ABI | typeof CLASSIC_ABI, args: readonly unknown[], fees: Awaited<ReturnType<typeof feePlan>>, label: string): Promise<SendResult> {
    const go = () => sendContract({ account: this.me.evm, address, abi: abi as never, functionName: "transmit", args, fees, dryRun: this.o.dryRun });
    let r = await go();
    if (!r.ok && r.refusal) {
      this.log(`  ${label}: window refusal (${r.refusal}) — reopening window and retrying`);
      await ensureWindow(this.me.acc, { targets: this.targets(), minTxs: 1_000_000n, dryRun: this.o.dryRun, log: this.log }); // force re-open
      r = await go();
    }
    this.log(`  ${label}.transmit: ${r.ok ? (r.hash ? `OK ${EXPLORER_TX}${r.hash} gas ${r.gasUsed}` : r.error) : `FAILED ${r.reason ?? r.error}`}`);
    return r;
  }

  async run() {
    if (!this.o.dryRun) await this.ensureWindow().catch((e) => this.log(`window: ${e.message}`));
    for (;;) {
      await this.tick();
      if (this.o.once) return;
      if (this.o.rounds && this.transmitted >= this.o.rounds) { this.log(`${this.transmitted} round(s) transmitted — stopping (--rounds)`); return; }
      await sleep(POLL_S * 1000);
    }
  }
}

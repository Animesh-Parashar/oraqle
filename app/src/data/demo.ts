// DEMO data source: deterministic, time-driven rounds so the UI is fully demonstrable
// before contracts are live. Signatures in the Round Inspector are REAL ML-DSA-87
// signatures produced in-browser with demo keys, so client-side verification is genuine.
import { mldsa87 } from "@qorechain/pqc";
import { getAddress, keccak256, parseUnits, toBytes, toHex, type Address, type Hex } from "viem";
import { FEEDS, TOKENS, type FeedKey } from "../config";
import { toQor } from "../lib/bech32";
import { observationMessage } from "../lib/obs";
import type { AttackLog, DataSource, FeedState, Member, Position, RoundDetail, RoundInfo, TwinSide, VaultState } from "./types";

const HB = 20; // seconds between demo rounds
// Rounds count from T0 (2026-10-01, or 30 days ago if the clock is earlier).
const T0 = Math.min(Math.floor(Date.UTC(2026, 9, 1) / 1000), Math.floor(Date.now() / 1000) - 30 * 86400);
const addr = (s: string): Address => getAddress(keccak256(toBytes(s)).slice(0, 42));
const h = (s: string) => keccak256(toBytes(s));
const rnd = (s: string) => parseInt(h(s).slice(2, 10), 16) / 0xffffffff;

export const DEMO_ADDR = {
  oraqle: addr("demo:OraqleAggregator"),
  classic: addr("demo:ClassicAggregator"),
  vault: addr("demo:QVault"),
  vaultClassic: addr("demo:QVaultClassic"),
  transmitter: addr("demo:transmitter"),
  alice: addr("demo:alice"),
  bob: addr("demo:bob"),
  carol: addr("demo:carol"),
  attacker: addr("demo:attacker"),
};

const BASE: Record<FeedKey, number> = { "ETH/USD": 3412.55, "BTC/USD": 97_240.1 };
const latestId = () => BigInt(Math.floor((Date.now() / 1000 - T0) / HB));
const toP = (x: number) => parseUnits(x.toFixed(8), 8);

function priceAt(feed: FeedKey, r: bigint): number {
  const n = Number(r);
  const k = feed === "ETH/USD" ? 1 : 1.3;
  const drift = 0.006 * Math.sin(n / (90 * k)) + 0.0025 * Math.sin(n / (17 * k)) + 0.0009 * Math.sin(n / 3.1);
  return BASE[feed] * (1 + drift + (rnd(`${feed}:${n}`) - 0.5) * 0.0006);
}
function bitmapAt(feed: FeedKey, r: bigint): number {
  const x = rnd(`bm:${feed}:${r}`);
  if (x < 0.1) return 0b11111 & ~(1 << Number(r % 5n));
  if (x < 0.13) return 0b11111 & ~(1 << Number(r % 5n)) & ~(1 << Number((r + 2n) % 5n));
  return 0b11111;
}
function roundAt(feed: FeedKey, r: bigint): RoundInfo {
  const f = FEEDS.find((x) => x.key === feed)!;
  return {
    feed, feedId: f.id, roundId: r, price: toP(priceAt(feed, r)), updatedAt: T0 + Number(r) * HB,
    signerBitmap: bitmapAt(feed, r), transmitter: DEMO_ADDR.transmitter, txHash: h(`demo:tx:${feed}:${r}`),
    blockNumber: 10_560_000n + r * 15n,
  };
}

// ---- demo keys (real ML-DSA-87, deterministic seeds) ----
type Kp = { publicKey: Uint8Array; secretKey: Uint8Array };
const keyCache = new Map<string, Kp>();
function kp(name: string): Kp {
  let k = keyCache.get(name);
  if (!k) { k = mldsa87.keygen(toBytes(h(`oraqle-demo-seed:${name}`))); keyCache.set(name, k); }
  return k;
}
const memberAddr = (role: string, i: number) => addr(`demo:${role}:${i}`);

function member(role: "reporter" | "council", i: number, withKey: boolean): Member {
  const a = memberAddr(role, i);
  const pk = withKey ? toHex(kp(`${role}${i}`).publicKey) : null;
  let obs = 0, last: number | null = null;
  if (role === "reporter") {
    const L = latestId();
    for (const f of FEEDS) for (let r = L; r > L - 200n; r--) if ((bitmapAt(f.key, r) >> i) & 1) { obs++; last = Math.max(last ?? 0, T0 + Number(r) * HB); }
    obs = obs * 31 + 17 * i; // pretend longer history
  }
  return {
    index: i, address: a, qor1: toQor(a),
    key: pk ? { registered: true, algorithmId: 1, pubkey: pk, possessionProven: true } : null,
    fingerprint: pk ? keccak256(pk) : null, observations: obs, lastSeen: last,
  };
}

// ---- Q-Day drill (demo attack log & twin state machine) ----
const DEMO_LOG: AttackLog = {
  source: "demo",
  generatedAt: "2026-11-21T14:02:11Z",
  steps: [
    { id: 1, target: "classic", title: "Forge ETH/USD = $1.00", detail: "3 observations signed with the leaked secp256k1 reporter keys R0, R1, R2", price: "1.00", success: true, result: "Round finalized at $1.00 — ecrecover accepted every forged signature" },
    { id: 2, target: "oraqle", title: "Forge ETH/USD = $1.00", detail: "Same leaked keys; 65-byte ECDSA signatures placed in the ML-DSA slot", price: "1.00", success: false, result: "Reverted — pqcVerify rejects non-ML-DSA signatures", error: "BadSignature(0)" },
    { id: 3, target: "classic", title: "Liquidate Alice at the fake $1 price", detail: "Repay 9.09 qUSD-classic, seize her entire 10 fETH collateral", success: true, result: "Alice liquidated — 10 fETH (≈$34k) seized for $9.09" },
    { id: 4, target: "oraqle", title: "Liquidate Alice on the Oraqle vault", detail: "Oraqle still reports the honest price; her health is 227%", success: false, result: "Reverted — position is healthy", error: "NotLiquidatable()" },
    { id: 5, target: "classic", title: "Forge ETH/USD = $10,000,000", detail: "Jump > maxJumpBps needs a supermajority — attacker simply signs with 4 leaked keys", price: "10000000", success: true, result: "Round finalized at $10,000,000" },
    { id: 6, target: "oraqle", title: "Forge ETH/USD = $10,000,000 with random 4,627-byte ML-DSA sigs", detail: "Right size, right format, no secret key", price: "10000000", success: false, result: "Reverted — lattice signature does not verify", error: "BadSignature(0)" },
    { id: 7, target: "classic", title: "Mint max qUSD-classic against 1 fETH", detail: "Collateral valued at $10M ⇒ 150% MCR allows 6.67M qUSD-classic", success: true, result: "Minted 6,666,666 qUSD-classic — vault insolvent" },
    { id: 8, target: "oraqle", title: "Replay genuine ML-DSA-87 sigs from the last round as next round", detail: "Real signatures, harvested from public calldata", success: false, result: "Reverted — message binds roundId, so the replay fails", error: "BadSignature(0)" },
    { id: 9, target: "oraqle", title: "Replay ETH/USD signatures on the BTC/USD feed", detail: "Cross-feed replay", success: false, result: "Reverted — message binds feedId", error: "BadSignature(0)" },
  ],
};
for (const s of DEMO_LOG.steps) s.txHash = h(`demo:attack:${s.id}`);

const E18 = 10n ** 18n;
function vaultAt(kind: "oraqle" | "classic", step: number, honest: bigint): VaultState {
  const forged = kind === "classic" ? (step >= 5 ? toP(10_000_000) : step >= 1 ? toP(1) : null) : null;
  const mark = forged ?? honest;
  const pos: Position[] = [
    { user: DEMO_ADDR.alice, label: "Alice", collateral: 10n * E18, debt: 15_000n * E18, healthBps: 0n, liquidated: false },
    { user: DEMO_ADDR.bob, label: "Bob", collateral: 6n * E18, debt: 9_000n * E18, healthBps: 0n, liquidated: false },
    { user: DEMO_ADDR.carol, label: "Carol", collateral: 4n * E18, debt: 4_200n * E18, healthBps: 0n, liquidated: false },
  ];
  const liq: VaultState["liquidations"] = [];
  if (kind === "classic" && step >= 3) {
    pos[0] = { ...pos[0], collateral: 0n, debt: 15_000n * E18 - 9_090_000_000_000_000_000n, liquidated: true };
    liq.push({ user: DEMO_ADDR.alice, liquidator: DEMO_ADDR.attacker, repay: 9_090_000_000_000_000_000n, seized: 10n * E18, txHash: DEMO_LOG.steps[2].txHash as Hex });
  }
  if (kind === "classic" && step >= 7) pos.push({ user: DEMO_ADDR.attacker, label: "Attacker", collateral: 1n * E18, debt: 6_666_666n * E18, healthBps: 0n, liquidated: false });
  for (const p of pos) p.healthBps = p.debt === 0n ? 0n : (p.collateral * mark * 10_000n) / 10n ** 8n / p.debt;
  return {
    kind, address: kind === "classic" ? DEMO_ADDR.vaultClassic : DEMO_ADDR.vault,
    qusdSymbol: kind === "classic" ? "qUSD-classic" : "qUSD", collateralSymbol: "fETH", collateralDecimals: TOKENS.fETH.decimals,
    markPrice: mark, refPrice: honest,
    totalCollateral: pos.reduce((a, p) => a + p.collateral, 0n) + (kind === "classic" && step >= 3 ? 0n : 0n),
    totalDebt: pos.reduce((a, p) => a + p.debt, 0n),
    positions: pos, liquidations: liq,
  };
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const demoSource: DataSource = {
  mode: "demo",
  async meta() {
    return { address: DEMO_ADDR.oraqle, threshold: 3, superThreshold: 4, reportersCount: 5, councilThreshold: 2, councilSize: 3, govNonce: 4n, paused: false, abi: "hand-written", latestBlock: 10_560_000n + latestId() * 15n, scannedFrom: null };
  },
  async feeds(): Promise<FeedState[]> {
    const L = latestId();
    return FEEDS.map((f) => {
      const history = Array.from({ length: 60 }, (_, i) => roundAt(f.key, L - BigInt(i)));
      return { key: f.key, feedId: f.id, latest: history[0], history };
    });
  },
  async members() {
    await delay(30);
    return {
      reporters: Array.from({ length: 5 }, (_, i) => member("reporter", i, true)),
      council: Array.from({ length: 3 }, (_, i) => member("council", i, true)),
    };
  },
  async round(feed, roundId): Promise<RoundDetail> {
    const r = roundId === "latest" ? latestId() : roundId;
    if (r < 1n || r > latestId()) throw new Error(`Round ${r} does not exist yet`);
    const round = roundAt(feed, r);
    await delay(50);
    const observations = [];
    for (let i = 0; i < 5; i++) {
      if (!((round.signerBitmap >> i) & 1)) continue;
      const price = toP(priceAt(feed, r) * (1 + (rnd(`obs:${feed}:${r}:${i}`) - 0.5) * 0.0008));
      const observedAt = BigInt(round.updatedAt - 1 - Math.floor(rnd(`t:${r}:${i}`) * 4));
      const message = observationMessage(DEMO_ADDR.oraqle, round.feedId, r, price, observedAt);
      const k = kp(`reporter${i}`);
      const signature = toHex(mldsa87.sign(k.secretKey, toBytes(message)));
      observations.push({ reporterIndex: i, reporter: memberAddr("reporter", i), price, observedAt, signature, key: { registered: true, algorithmId: 1, pubkey: toHex(k.publicKey), possessionProven: true }, message, contractMessage: null });
    }
    // the on-chain median equals the median of observations
    const sorted = observations.map((o) => o.price).sort((a, b) => (a < b ? -1 : 1));
    const m = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2n;
    round.price = m;
    const calldataBytes = 4 + 32 * 3 + observations.reduce((a) => a + 32 * 6 + Math.ceil(4627 / 32) * 32, 0);
    return { round, aggregator: DEMO_ADDR.oraqle, txHash: round.txHash, calldataBytes, gasUsed: 1_180_000n + BigInt(observations.length) * 212_000n, observations, note: "Demo mode: signatures produced in your browser with deterministic demo keys." };
  },
  async twin(step = DEMO_LOG.steps.length) {
    const L = latestId();
    const honest = roundAt("ETH/USD", L).price;
    const hist = (forge: boolean) =>
      Array.from({ length: 40 }, (_, i) => {
        const r = L - 39n + BigInt(i);
        let p = roundAt("ETH/USD", r).price;
        if (forge && i >= 33) p = toP(1);
        if (forge && i >= 37) p = toP(10_000_000);
        return { roundId: r, price: p, t: T0 + Number(r) * HB };
      });
    const side = (kind: "classic" | "oraqle"): TwinSide => {
      const v = vaultAt(kind, step, honest);
      const forging = kind === "classic" && step >= 1;
      const h2 = hist(false);
      if (forging) { // append forged rounds after the honest history
        let r = L;
        h2.push({ roundId: ++r, price: toP(1), t: Date.now() / 1000 });
        if (step >= 5) h2.push({ roundId: ++r, price: toP(10_000_000), t: Date.now() / 1000 });
      }
      const last = h2[h2.length - 1];
      return {
        kind, address: kind === "classic" ? DEMO_ADDR.classic : DEMO_ADDR.oraqle,
        latest: { ...roundAt("ETH/USD", L), roundId: last.roundId, price: last.price },
        history: h2, vault: v,
      };
    };
    return { classic: side("classic"), oraqle: side("oraqle") };
  },
  async vault(kind) {
    return vaultAt(kind, kind === "classic" ? DEMO_LOG.steps.length : 0, roundAt("ETH/USD", latestId()).price);
  },
  async attackLog() {
    return DEMO_LOG;
  },
};

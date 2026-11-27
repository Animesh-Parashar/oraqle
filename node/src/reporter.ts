/**
 * Oraqle reporter: `oraqle reporter --index i [--port 70i0]`.
 *
 *   GET /observation?feed=ETH/USD&round=N
 *     -> { reporter, reporterIndex, feed, feedId, roundId, price, observedAt, signature, pubkeyHash,
 *          message, classic: { signature, signer } | null, sources, fallback }
 *   GET /price?feed=ETH/USD -> unsigned current median (no round committed)
 *   GET /observation?...&classicRound=M  (optional: round of the ClassicAggregator twin, default N)
 *   GET /health -> { ok, reporter, index, pubkeyHash, aggregator }
 *
 * ML-DSA-87 signs the exact `observationMessage` bytes. The same (price, observedAt) is also
 * signed with the reporter's secp256k1 key for the ClassicAggregator twin (EIP-191).
 *
 * Anti-equivocation: every signed (aggregator, feed, round) is persisted to data/reporter-<i>.json
 * BEFORE the signature leaves the process. A repeated request returns the stored observation.
 * A different price for a round already signed is refused, unless the stored observation has
 * expired on chain (older than maxObservationAge + 30 s, so its signature can no longer be used).
 * Rounds other than latest+1 (when the chain is reachable) are refused, so no pre-signing.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Address, Hex } from "viem";
import {
  DATA_DIR, EVM_CHAIN_ID, FEEDS, FEED_IDS, loadDeployments, reporterPort, type FeedName,
} from "./config.js";
import { reporter as reporterRole, type Role } from "./accounts.js";
import { mldsaSign, observationMessage, pubkeyHash, signClassic, type ObsFields } from "./message.js";
import { formatPrice, reporterPrice, type Aggregated } from "./sources.js";
import { ORAQLE_ABI } from "./abi.js";
import { publicClient } from "./evm.js";

export interface SignedObservation {
  reporter: Address;
  reporterIndex: number;
  feed: FeedName;
  feedId: Hex;
  roundId: string;
  price: string;
  priceHuman: string;
  observedAt: number;
  signature: Hex;
  pubkeyHash: Hex;
  message: Hex;
  aggregator: Address;
  classic: { aggregator: Address; round: string; signature: Hex; signer: Address } | null;
  sources?: { source: string; price: string }[];
  fallback?: boolean;
}

interface Store { version: 1; signed: Record<string, SignedObservation> }

export interface ReporterOpts {
  index: number;
  port?: number;
  aggregator: Address;
  classic?: Address;
  chainId?: number;
  maxObservationAge?: number;
  role?: Role;
  storePath?: string;
  /** Inject prices (tests / offline). */
  priceFn?: (feed: FeedName) => Promise<Pick<Aggregated, "price"> & Partial<Aggregated>>;
  /** Return the latest finalized roundId (or undefined if unknown); default reads the chain. */
  latestRoundFn?: (feed: FeedName) => Promise<bigint | undefined>;
  now?: () => number;
  log?: (s: string) => void;
}

export class Reporter {
  readonly o: Required<Pick<ReporterOpts, "index" | "aggregator" | "chainId" | "maxObservationAge" | "storePath">> & ReporterOpts;
  private store: Store;
  private role!: Role;
  private priceCache = new Map<FeedName, { at: number; v: Awaited<ReturnType<NonNullable<ReporterOpts["priceFn"]>>> }>();
  private locks = new Map<string, Promise<unknown>>();

  constructor(o: ReporterOpts) {
    this.o = {
      chainId: EVM_CHAIN_ID,
      maxObservationAge: Number(process.env.ORAQLE_MAX_OBS_AGE ?? 300),
      storePath: resolve(DATA_DIR, `reporter-${o.index}.json`),
      ...o,
    };
    this.store = existsSync(this.o.storePath)
      ? (JSON.parse(readFileSync(this.o.storePath, "utf8")) as Store)
      : { version: 1, signed: {} };
  }

  async init(): Promise<this> {
    this.role = this.o.role ?? (await reporterRole(this.o.index));
    return this;
  }

  get address(): Address { return this.role.acc.evm as Address; }
  get pkHash(): Hex { return pubkeyHash(this.role.acc.pqc.publicKey); }

  private now() { return this.o.now ? this.o.now() : Math.floor(Date.now() / 1000); }
  private log(s: string) { (this.o.log ?? console.log)(`[R${this.o.index}] ${s}`); }

  private persist() {
    mkdirSync(resolve(this.o.storePath, ".."), { recursive: true });
    const keys = Object.keys(this.store.signed);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete this.store.signed[k];
    const tmp = `${this.o.storePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.store, null, 1));
    renameSync(tmp, this.o.storePath);
  }

  private async price(feed: FeedName) {
    const c = this.priceCache.get(feed);
    if (c && this.now() - c.at < 5) return c.v;
    const v = this.o.priceFn ? await this.o.priceFn(feed) : await reporterPrice(this.o.index, feed);
    this.priceCache.set(feed, { at: this.now(), v });
    return v;
  }

  private async latestRound(feed: FeedName): Promise<bigint | undefined> {
    if (this.o.latestRoundFn) return this.o.latestRoundFn(feed);
    try {
      const r = (await publicClient.readContract({ address: this.o.aggregator, abi: ORAQLE_ABI, functionName: "latestRound", args: [FEED_IDS[feed]] })) as readonly [bigint, bigint, bigint];
      return r[0];
    } catch {
      return undefined; // contract not deployed / chain unreachable: skip the check
    }
  }

  /** Serialise per (feed, round) so concurrent requests can't race two prices. */
  async observe(feed: FeedName, roundId: bigint, classicRound: bigint = roundId): Promise<SignedObservation> {
    const key = `${this.o.aggregator.toLowerCase()}|${feed}|${roundId}`;
    const prev = this.locks.get(key) ?? Promise.resolve();
    const p = prev.catch(() => undefined).then(() => this.observeLocked(key, feed, roundId, classicRound));
    this.locks.set(key, p);
    try { return await p; } finally { if (this.locks.get(key) === p) this.locks.delete(key); }
  }

  private async observeLocked(key: string, feed: FeedName, roundId: bigint, classicRound: bigint): Promise<SignedObservation> {
    if (!FEEDS.includes(feed)) throw new HttpError(400, `unknown feed ${feed}`);
    if (roundId < 1n) throw new HttpError(400, "round must be >= 1");
    const latest = await this.latestRound(feed);
    if (latest !== undefined && roundId !== latest + 1n) throw new HttpError(409, `round ${roundId} is not next (latest finalized ${latest})`);

    const existing = this.store.signed[key];
    const now = this.now();
    const expired = existing && now - existing.observedAt > this.o.maxObservationAge + 30;
    if (existing && !expired) {
      // idempotent: same signed observation. The classic twin (demo only) may be at another round:
      // re-sign the SAME price/observedAt for it if asked.
      if (this.o.classic && existing.classic && existing.classic.round !== classicRound.toString()) {
        const f: ObsFields = { chainId: this.o.chainId, aggregator: this.o.classic, feedId: existing.feedId, roundId: classicRound, price: BigInt(existing.price), observedAt: BigInt(existing.observedAt) };
        return { ...existing, classic: { aggregator: this.o.classic, round: classicRound.toString(), signature: await signClassic(this.role.evm, f), signer: this.role.evm.address } };
      }
      return existing;
    }

    const agg = await this.price(feed);
    if (existing && expired) this.log(`round ${roundId} ${feed}: previous observation expired on chain, re-signing`);

    const fields: ObsFields = { chainId: this.o.chainId, aggregator: this.o.aggregator, feedId: FEED_IDS[feed], roundId, price: agg.price, observedAt: BigInt(now) };
    const message = observationMessage(fields);
    const signature = mldsaSign(this.role.acc.pqc.secretKey, message);
    let classic: SignedObservation["classic"] = null;
    if (this.o.classic) {
      const cs = await signClassic(this.role.evm, { ...fields, aggregator: this.o.classic, roundId: classicRound });
      classic = { aggregator: this.o.classic, round: classicRound.toString(), signature: cs, signer: this.role.evm.address };
    }
    const obs: SignedObservation = {
      reporter: this.address,
      reporterIndex: this.o.index,
      feed, feedId: FEED_IDS[feed],
      roundId: roundId.toString(),
      price: agg.price.toString(),
      priceHuman: formatPrice(agg.price),
      observedAt: now,
      signature,
      pubkeyHash: this.pkHash,
      message,
      aggregator: this.o.aggregator,
      classic,
      sources: agg.quotes?.map((q) => ({ source: q.source, price: formatPrice(q.price) })),
      fallback: agg.fallback,
    };
    this.store.signed[key] = obs;
    this.persist(); // persist BEFORE releasing the signature
    this.log(`signed ${feed} r${roundId} = ${obs.priceHuman} (${obs.sources?.map((s) => s.source).join(",") ?? "injected"})`);
    return obs;
  }

  /** Strict equivocation guard used by tests/tools: would signing `price` for this round conflict? */
  wouldEquivocate(feed: FeedName, roundId: bigint, price: bigint): boolean {
    const e = this.store.signed[`${this.o.aggregator.toLowerCase()}|${feed}|${roundId}`];
    return !!e && BigInt(e.price) !== price && this.now() - e.observedAt <= this.o.maxObservationAge + 30;
  }

  handler = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify(body));
    };
    try {
      if (url.pathname === "/health") return send(200, { ok: true, reporter: this.address, index: this.o.index, pubkeyHash: this.pkHash, aggregator: this.o.aggregator, classic: this.o.classic ?? null });
      if (url.pathname === "/price") {
        // Unsigned current price (lets the transmitter test heartbeat/deviation without committing a round).
        const feed = (url.searchParams.get("feed") ?? "") as FeedName;
        if (!FEEDS.includes(feed)) return send(400, { error: `unknown feed ${feed}` });
        const a = await this.price(feed);
        return send(200, { feed, price: a.price.toString(), priceHuman: formatPrice(a.price), sources: a.quotes?.map((q) => ({ source: q.source, price: formatPrice(q.price), ms: q.ms })), errors: a.errors, fallback: a.fallback });
      }
      if (url.pathname === "/observation") {
        const feed = (url.searchParams.get("feed") ?? "") as FeedName;
        const round = url.searchParams.get("round");
        const cRound = url.searchParams.get("classicRound") ?? round;
        if (!round || !/^\d+$/.test(round) || !cRound || !/^\d+$/.test(cRound)) return send(400, { error: "round required" });
        return send(200, await this.observe(feed, BigInt(round), BigInt(cRound)));
      }
      send(404, { error: "not found" });
    } catch (e) {
      const code = e instanceof HttpError ? e.code : 502;
      send(code, { error: e instanceof Error ? e.message : String(e) });
    }
  };

  listen(port = this.o.port ?? reporterPort(this.o.index)): Promise<Server> {
    const srv = createServer(this.handler);
    return new Promise((ok) => srv.listen(port, "127.0.0.1", () => {
      this.log(`listening on http://127.0.0.1:${port}  ${this.address}  pk#${this.pkHash.slice(2, 10)}`);
      ok(srv);
    }));
  }
}

export class HttpError extends Error { constructor(public code: number, msg: string) { super(msg); } }

export async function startReporter(index: number, opts: Partial<ReporterOpts> = {}): Promise<{ reporter: Reporter; server: Server }> {
  const d = loadDeployments();
  const aggregator = (opts.aggregator ?? d.OraqleAggregator) as Address | undefined;
  if (!aggregator) throw new Error("OraqleAggregator address unknown (deployments/diana.json or ORAQLE_ORACLE)");
  const reporter = await new Reporter({ index, aggregator, classic: (opts.classic ?? d.ClassicAggregator) as Address | undefined, ...opts }).init();
  const server = await reporter.listen(opts.port);
  return { reporter, server };
}

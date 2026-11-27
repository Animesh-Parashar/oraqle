import { describe, expect, it, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { generateMnemonic } from "@qorechain/sdk";
import { Reporter } from "../src/reporter.js";
import { role } from "../src/accounts.js";
import { mldsaVerify, observationMessage, recoverClassic } from "../src/message.js";
import { FEED_IDS } from "../src/config.js";

const AGG = "0x1111111111111111111111111111111111111111" as Address;
const CLS = "0x2222222222222222222222222222222222222222" as Address;
const mnemonic = generateMnemonic(256);

let dir: string;
let price = 170000000000n;
let now = 1_800_000_000;
let latest: bigint | undefined = 0n;
const mk = async (store = join(dir, "r.json")) =>
  new Reporter({ index: 0, aggregator: AGG, classic: CLS, storePath: store, maxObservationAge: 300, role: await role("R0", mnemonic),
    priceFn: async () => ({ price }), latestRoundFn: async () => latest, now: () => now, log: () => {} }).init();

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "oraqle-")); price = 170000000000n; now = 1_800_000_000; latest = 0n; });

describe("reporter", () => {
  it("signs the exact observation message with ML-DSA-87 + classic sig", async () => {
    const r = await mk();
    const ob = await r.observe("ETH/USD", 1n);
    const R0 = await role("R0", mnemonic);
    const msg = observationMessage({ chainId: 9800, aggregator: AGG, feedId: FEED_IDS["ETH/USD"], roundId: 1n, price, observedAt: BigInt(now) });
    expect(ob.message).toBe(msg);
    expect(mldsaVerify(R0.acc.pqc.publicKey, msg, ob.signature)).toBe(true);
    expect(await recoverClassic({ chainId: 9800, aggregator: CLS, feedId: FEED_IDS["ETH/USD"], roundId: 1n, price, observedAt: BigInt(now) }, ob.classic!.signature)).toBe(R0.evm.address);
    expect(ob.reporter).toBe(R0.acc.evm);
  });
  it("is idempotent and refuses to equivocate, even across restarts", async () => {
    const r = await mk();
    const a = await r.observe("ETH/USD", 1n);
    price = 999n; now += 10;
    const b = await r.observe("ETH/USD", 1n);
    expect(b.price).toBe(a.price);
    expect(b.signature).toBe(a.signature);
    const r2 = await mk(); // restart: reads persisted store
    const c = await r2.observe("ETH/USD", 1n);
    expect(c.signature).toBe(a.signature);
    expect(r2.wouldEquivocate("ETH/USD", 1n, 999n)).toBe(true);
  });
  it("concurrent requests for one round produce one signature", async () => {
    const r = await mk();
    const [a, b] = await Promise.all([r.observe("ETH/USD", 1n), (price = 5n, r.observe("ETH/USD", 1n))]);
    expect(a.signature).toBe(b.signature);
  });
  it("re-signs only after the old observation expired on chain", async () => {
    const r = await mk();
    const a = await r.observe("ETH/USD", 1n);
    price = 171000000000n; now += 331;
    const b = await r.observe("ETH/USD", 1n);
    expect(b.price).toBe("171000000000");
    expect(b.signature).not.toBe(a.signature);
  });
  it("refuses rounds that are not latest+1", async () => {
    const r = await mk();
    latest = 5n;
    await expect(r.observe("ETH/USD", 5n)).rejects.toThrow(/not next/);
    await expect(r.observe("ETH/USD", 9n)).rejects.toThrow(/not next/);
    await expect(r.observe("ETH/USD", 6n)).resolves.toBeTruthy();
  });
  it("classic twin at a different round gets same price/observedAt re-signed", async () => {
    const r = await mk();
    const a = await r.observe("ETH/USD", 1n, 1n);
    const b = await r.observe("ETH/USD", 1n, 4n);
    expect(b.signature).toBe(a.signature);
    expect(b.classic!.round).toBe("4");
    const R0 = await role("R0", mnemonic);
    expect(await recoverClassic({ chainId: 9800, aggregator: CLS, feedId: FEED_IDS["ETH/USD"], roundId: 4n, price: BigInt(a.price), observedAt: BigInt(a.observedAt) }, b.classic!.signature)).toBe(R0.evm.address);
  });
  it("HTTP: /observation, /price, /health", async () => {
    const r = await mk();
    const srv = await r.listen(0);
    const port = (srv.address() as { port: number }).port;
    const j = await (await fetch(`http://127.0.0.1:${port}/observation?feed=ETH/USD&round=1`)).json();
    expect(j.roundId).toBe("1");
    expect((await fetch(`http://127.0.0.1:${port}/observation?feed=DOGE/USD&round=1`)).status).toBe(400);
    expect((await (await fetch(`http://127.0.0.1:${port}/price?feed=BTC/USD`)).json()).price).toBe(price.toString());
    expect((await (await fetch(`http://127.0.0.1:${port}/health`)).json()).ok).toBe(true);
    srv.close();
  });
});

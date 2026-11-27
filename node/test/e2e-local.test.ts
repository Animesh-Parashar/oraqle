/**
 * End-to-end on a local hardhat node (gated on ORAQLE_HH_RPC):
 * 5 in-process reporters (real ML-DSA-87 + secp256k1 sigs) -> Transmitter -> OraqleAggregator + ClassicAggregator,
 * with precompile mocks at 0x…0a01/0a02 holding the reporters' REAL ML-DSA-87 pubkeys. MockPqcVerify only
 * accepts tuples this test pre-approves after verifying them with real ML-DSA-87 in JS.
 * Then the Q-Day attack script runs against it.
 *
 *   (cd ../contracts && npx hardhat node --port 8645) &
 *   ORAQLE_HH_RPC=http://127.0.0.1:8645 npx vitest run test/e2e-local.test.ts
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import type { Abi, Address, Hex } from "viem";
import type { Server } from "node:http";

const RPC = process.env.ORAQLE_HH_RPC;
const ROOT = resolve(__dirname, "../..");
const ART = (n: string) => resolve(ROOT, `contracts/artifacts/src/${n.startsWith("Mock") ? "test/" : ""}${n}.sol/${n}.json`);
const run = !!RPC && existsSync(ART("OraqleAggregator")) && existsSync(ART("MockPqcVerify"));
const HH = "test test test test test test test test test test test junk";

describe.skipIf(!run)("e2e on local hardhat", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oraqle-e2e-"));
  const servers: Server[] = [];
  let mods: any;
  let oracle: Address, classic: Address;
  const prices = [170000000000n, 170100000000n, 169900000000n, 170050000000n, 170200000000n];

  beforeAll(async () => {
    Object.assign(process.env, {
      ORAQLE_EVM: RPC, ORAQLE_EVM_CHAIN_ID: "31337", ORAQLE_MNEMONIC: HH, ORAQLE_NO_WINDOW: "1", ORAQLE_DATA_DIR: tmp,
    });
    const viem = await import("viem");
    const { privateKeyToAccount } = await import("viem/accounts");
    const { hardhat } = await import("viem/chains");
    const chain = { ...hardhat, rpcUrls: { default: { http: [RPC!] } } };
    const pub = viem.createPublicClient({ chain, transport: viem.http(RPC) });
    const wal = viem.createWalletClient({ chain, transport: viem.http(RPC), account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80") });
    const art = (n: string) => JSON.parse(readFileSync(ART(n), "utf8")) as { abi: Abi; bytecode: Hex };
    const deploy = async (n: string, args: unknown[] = []) => {
      const a = art(n);
      const hash = await wal.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
      return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    const write = async (address: Address, n: string, functionName: string, args: unknown[]) =>
      pub.waitForTransactionReceipt({ hash: await wal.writeContract({ address, abi: art(n).abi, functionName, args } as never) });

    for (const [n, at] of [["MockPqcVerify", "0x0000000000000000000000000000000000000a01"], ["MockPqcKeyStatus", "0x0000000000000000000000000000000000000a02"]] as const) {
      const tmpAddr = await deploy(n);
      await pub.request({ method: "hardhat_setCode" as never, params: [at, await pub.getCode({ address: tmpAddr })] as never });
    }
    const accounts = await import("../src/accounts.js");
    const reps = await Promise.all([0, 1, 2, 3, 4].map((i) => accounts.reporter(i)));
    const council = await Promise.all([0, 1, 2].map((i) => accounts.councilMember(i)));
    for (const r of [...reps, ...council]) await write("0x0000000000000000000000000000000000000a02", "MockPqcKeyStatus", "setKey", [r.acc.evm, viem.bytesToHex(r.acc.pqc.publicKey), true]);
    const F = [viem.keccak256(viem.toBytes("ETH/USD")), viem.keccak256(viem.toBytes("BTC/USD"))];
    const cfg = { enabled: true, maxObservationAge: 300, heartbeat: 600, maxJumpBps: 1000 };
    const repAddrs = reps.map((r) => r.acc.evm);
    oracle = await deploy("OraqleAggregator", [repAddrs, 3, 4, council.map((c) => c.acc.evm), 2, F, [cfg, cfg]]);
    classic = await deploy("ClassicAggregator", [repAddrs, 3, 4, F, [cfg, cfg]]);
    const depFile = join(tmp, "local.json");
    writeFileSync(depFile, JSON.stringify({ contracts: { oraqleAggregator: { address: oracle }, classicAggregator: { address: classic } } }));
    process.env.ORAQLE_DEPLOYMENTS = depFile;

    const { Reporter } = await import("../src/reporter.js");
    const urls: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await new Reporter({ index: i, aggregator: oracle, classic, chainId: 31337, priceFn: async () => ({ price: prices[i] }), log: () => {} }).init();
      const s = await r.listen(0); servers.push(s);
      urls.push(`http://127.0.0.1:${(s.address() as { port: number }).port}`);
    }
    const { Transmitter } = await import("../src/transmitter.js");
    const { mldsaVerify, observationMessage } = await import("../src/message.js");
    mods = { Transmitter, urls, pub, art, write, mldsaVerify, observationMessage, viem, reps, F };
  }, 120_000);

  afterAll(() => { for (const s of servers) s.close(); });

  /** Approve exactly the tuples that verify with real ML-DSA-87 (what the real precompile would accept). */
  async function approveReal(t: any, feed: "ETH/USD" | "BTC/USD", roundId: bigint) {
    const good = await t.collect(feed, roundId);
    for (const g of good) {
      const pk = mods.viem.bytesToHex(mods.reps[g.index].acc.pqc.publicKey);
      const msg = mods.observationMessage({ chainId: 31337, aggregator: oracle, feedId: g.feedId, roundId, price: BigInt(g.price), observedAt: BigInt(g.observedAt) });
      expect(mods.mldsaVerify(pk, msg, g.signature)).toBe(true);
      const id = mods.viem.keccak256(mods.viem.encodePacked(["bytes", "bytes", "bytes"], [pk, g.signature, msg]));
      const onchainId = await mods.pub.readContract({ address: "0x0000000000000000000000000000000000000a01", abi: mods.art("MockPqcVerify").abi, functionName: "tupleId", args: [pk, g.signature, msg] });
      await mods.write("0x0000000000000000000000000000000000000a01", "MockPqcVerify", "approve", [onchainId ?? id]);
    }
  }

  it("transmits a real ML-DSA-87 round to Oraqle and the same prices to Classic", async () => {
    const logs: string[] = [];
    const t = await new mods.Transmitter({ reporterUrls: mods.urls, log: (s: string) => logs.push(s) }).init();
    await approveReal(t, "ETH/USD", 1n);
    const r = await t.runRound("ETH/USD", 1n);
    if (!r.oraqle?.ok) console.log(logs.join("\n"));
    expect(r.oraqle?.ok).toBe(true);
    expect(r.classic?.ok).toBe(true);
    const [rid, price] = await mods.pub.readContract({ address: oracle, abi: mods.art("OraqleAggregator").abi, functionName: "latestRound", args: [mods.F[0]] });
    expect(rid).toBe(1n);
    expect(price).toBe(170050000000n); // median of the 5 injected prices
    const [crid, cprice] = await mods.pub.readContract({ address: classic, abi: mods.art("ClassicAggregator").abi, functionName: "latestRound", args: [mods.F[0]] });
    expect([crid, cprice]).toEqual([1n, 170050000000n]);
  }, 120_000);

  it("Q-Day attack: classic twin forged, every Oraqle attempt reverts", () => {
    const out = execFileSync(resolve(__dirname, "../node_modules/.bin/tsx"), [resolve(__dirname, "../scripts/attack.ts")], { env: process.env, encoding: "utf8", timeout: 120_000 });
    const logFile = join(tmp, "attack-log.json");
    const j = JSON.parse(readFileSync(logFile, "utf8"));
    const by = Object.fromEntries(j.entries.map((e: any) => [e.id, e]));
    if (!(by.A1.result === "success")) console.log(out);
    expect(by.A1.result).toBe("success");
    expect(by.A3.result).toBe("success");
    for (const id of ["B1", "B2", "B3", "B4a", "B4b"]) expect(by[id].result, `${id}: ${by[id].reason}`).toBe("reverted");
    expect(by.B1.reason).toMatch(/BadSignature|BadKeyLength|Signature/);
  }, 180_000);
});

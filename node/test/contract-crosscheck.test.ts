/**
 * Optional cross-check of the TS packing against the real contracts on a local hardhat node.
 * Runs only when ORAQLE_HH_RPC is set, e.g.:
 *   (cd ../contracts && npx hardhat node --port 8645) &
 *   ORAQLE_HH_RPC=http://127.0.0.1:8645 npx vitest run test/contract-crosscheck.test.ts
 */
import { describe, expect, it, beforeAll } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createPublicClient, createWalletClient, http, keccak256, toBytes, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hardhat } from "viem/chains";
import { REPO_DIR } from "../src/config.js";
import { GovAction, actionHash, classicDigest, govMessage, govParams, observationMessage } from "../src/message.js";

const RPC = process.env.ORAQLE_HH_RPC ?? "http://127.0.0.1:8645";
const art = (n: string) => JSON.parse(readFileSync(resolve(REPO_DIR, `contracts/artifacts/src/${n}.sol/${n}.json`), "utf8")) as { abi: Abi; bytecode: Hex };
const run = !!process.env.ORAQLE_HH_RPC && existsSync(resolve(REPO_DIR, "contracts/artifacts/src/OraqleAggregator.sol/OraqleAggregator.json"));

describe.skipIf(!run)("cross-check vs contracts (local hardhat)", () => {
  const chain = { ...hardhat, rpcUrls: { default: { http: [RPC!] } } };
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const wal = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80") });
  const F = keccak256(toBytes("ETH/USD")), B = keccak256(toBytes("BTC/USD"));
  const cfg = { enabled: true, maxObservationAge: 300, heartbeat: 600, maxJumpBps: 1000 };
  const reps = [1, 2, 3, 4, 5].map((i) => `0x${i.toString(16).padStart(40, "0")}` as Address);
  const council = [6, 7, 8].map((i) => `0x${i.toString(16).padStart(40, "0")}` as Address);
  let oraqle: Address, classic: Address, chainId: number;
  const deploy = async (n: string, args: unknown[]) => {
    const a = art(n);
    const hash = await wal.deployContract({ abi: a.abi, bytecode: a.bytecode, args } as never);
    return (await pub.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  beforeAll(async () => {
    chainId = await pub.getChainId();
    oraqle = await deploy("OraqleAggregator", [reps, 3, 4, council, 2, [F, B], [cfg, cfg]]);
    classic = await deploy("ClassicAggregator", [reps, 3, 4, [F, B], [cfg, cfg]]);
  });
  const cases = [
    { roundId: 1n, price: 170687500000n, observedAt: 1795354566n },
    { roundId: 18446744073709551615n, price: -1n, observedAt: 0n },
    { roundId: 42n, price: (1n << 191n) - 1n, observedAt: 18446744073709551615n },
  ];
  it("observationMessage byte-exact", async () => {
    for (const c of cases) {
      const onchain = await pub.readContract({ address: oraqle, abi: art("OraqleAggregator").abi, functionName: "observationMessage", args: [F, c.roundId, c.price, c.observedAt] });
      expect(onchain).toBe(observationMessage({ chainId, aggregator: oraqle, feedId: F, ...c }));
    }
  });
  it("classic observationDigest", async () => {
    for (const c of cases) {
      const onchain = await pub.readContract({ address: classic, abi: art("ClassicAggregator").abi, functionName: "observationDigest", args: [B, c.roundId, c.price, c.observedAt] });
      expect(onchain).toBe(classicDigest({ chainId, aggregator: classic, feedId: B, ...c }));
    }
  });
  it("actionHash + governanceMessage for every action type", async () => {
    const acts: [number, Hex][] = [
      [GovAction.ADD_REPORTER, govParams.addReporter(reps[0])],
      [GovAction.REMOVE_REPORTER, govParams.removeReporter(reps[1])],
      [GovAction.SET_THRESHOLDS, govParams.setThresholds(3, 4)],
      [GovAction.SET_FEED, govParams.setFeed(F, cfg)],
      [GovAction.PAUSE, govParams.pause(true)],
      [GovAction.SET_COUNCIL, govParams.setCouncil(council, 2)],
    ];
    const abi = art("OraqleAggregator").abi;
    for (const [t, p] of acts) {
      const ah = await pub.readContract({ address: oraqle, abi, functionName: "actionHash", args: [t, p] });
      expect(ah).toBe(actionHash(t, p));
      const gm = await pub.readContract({ address: oraqle, abi, functionName: "governanceMessage", args: [7n, t, p] });
      expect(gm).toBe(govMessage({ chainId, aggregator: oraqle, govNonce: 7n, actionHash: actionHash(t, p) }));
    }
  });
});

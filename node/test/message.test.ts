import { describe, expect, it } from "vitest";
import { hexToBytes, keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { generatePqcKeypair } from "@qorechain/sdk";
import {
  GovAction, actionHash, classicDigest, govMessage, govParams, mldsaSign, mldsaVerify, observationMessage,
  recoverClassic, signClassic, MLDSA87_SIG_BYTES,
} from "../src/message.js";

const AGG = "0x1111111111111111111111111111111111111111" as Address;
const FEED = keccak256(toBytes("ETH/USD"));
const base = { chainId: 9800, aggregator: AGG, feedId: FEED, roundId: 7n, price: 170687500000n, observedAt: 1795354566n };

// Hand-assembled vector: every field big-endian, packed (no padding) — independent of viem.encodePacked.
const hex = (n: bigint, bytes: number) => (n < 0n ? (1n << BigInt(bytes * 8)) + n : n).toString(16).padStart(bytes * 2, "0");
const ascii = (s: string) => Buffer.from(s, "ascii").toString("hex");
function manualObs(o: typeof base, domain = "ORAQLE:obs:v1"): Hex {
  return `0x${ascii(domain)}${hex(BigInt(o.chainId), 32)}${o.aggregator.slice(2).toLowerCase()}${o.feedId.slice(2)}${hex(o.roundId, 8)}${hex(o.price, 24)}${hex(o.observedAt, 8)}`;
}

describe("observation message", () => {
  it("matches the hand-packed layout (137 bytes)", () => {
    const m = observationMessage(base);
    expect(m).toBe(manualObs(base));
    expect(hexToBytes(m).length).toBe(13 + 32 + 20 + 32 + 8 + 24 + 8);
  });
  it("feed id is keccak256 of the name", () => {
    expect(FEED).toBe("0x0b43555ace6b39aae1b894097d0a9fc17f504c62fea598fa206cc6f5088e6e45"); // keccak256("ETH/USD")
  });
  it("known vector (pinned)", () => {
    expect(keccak256(observationMessage(base))).toMatchInlineSnapshot(`"0xf6d62bcab628b37b838ee23e0df3fe83ae04876246bb3fb3c6e1fbda88a7c86f"`);
  });
  it("int192 negative two's complement", () => {
    const m = observationMessage({ ...base, price: -1n });
    expect(m).toBe(manualObs({ ...base, price: -1n }));
    expect(m.slice(2 + (13 + 32 + 20 + 32 + 8) * 2, 2 + (13 + 32 + 20 + 32 + 8 + 24) * 2)).toBe("ff".repeat(24));
  });
  it("rejects out-of-range values", () => {
    expect(() => observationMessage({ ...base, roundId: 1n << 64n })).toThrow();
    expect(() => observationMessage({ ...base, price: 1n << 191n })).toThrow();
  });
  it("domain separation: chain/contract/feed/round change the bytes", () => {
    const m = observationMessage(base);
    expect(observationMessage({ ...base, chainId: 9801 })).not.toBe(m);
    expect(observationMessage({ ...base, aggregator: "0x2222222222222222222222222222222222222222" })).not.toBe(m);
    expect(observationMessage({ ...base, feedId: keccak256(toBytes("BTC/USD")) })).not.toBe(m);
    expect(observationMessage({ ...base, roundId: 8n })).not.toBe(m);
  });
});

describe("ML-DSA-87", () => {
  const kp = generatePqcKeypair();
  it("signs raw message bytes; verifies; rejects tampering and other keys", () => {
    const m = observationMessage(base);
    const sig = mldsaSign(kp.secretKey, m);
    expect(hexToBytes(sig).length).toBe(MLDSA87_SIG_BYTES);
    expect(kp.publicKey.length).toBe(2592);
    expect(mldsaVerify(kp.publicKey, m, sig)).toBe(true);
    expect(mldsaVerify(kp.publicKey, observationMessage({ ...base, price: base.price + 1n }), sig)).toBe(false);
    expect(mldsaVerify(generatePqcKeypair().publicKey, m, sig)).toBe(false);
    expect(mldsaVerify(kp.publicKey, m, "0x" + "00".repeat(MLDSA87_SIG_BYTES) as Hex)).toBe(false);
  });
  it("is deterministic (same sig twice)", () => {
    const m = observationMessage(base);
    expect(mldsaSign(kp.secretKey, m)).toBe(mldsaSign(kp.secretKey, m));
  });
  it("refuses the reserved qorechain- prefix", () => {
    expect(() => mldsaSign(kp.secretKey, new TextEncoder().encode("qorechain-x"))).toThrow(/reserved/);
  });
});

describe("governance message", () => {
  it("packs 13+32+20+32+32 bytes", () => {
    const ah = actionHash(GovAction.PAUSE, govParams.pause(true));
    const g = govMessage({ chainId: 9800, aggregator: AGG, govNonce: 3n, actionHash: ah });
    expect(g).toBe(`0x${ascii("ORAQLE:gov:v1")}${hex(9800n, 32)}${AGG.slice(2)}${hex(3n, 32)}${ah.slice(2)}`);
    expect(hexToBytes(g).length).toBe(129);
  });
  it("actionHash = keccak256(abi.encode(uint8, bytes))", () => {
    const p = govParams.addReporter("0x00000000000000000000000000000000000000aa");
    // abi.encode(uint8 1, bytes p): head [1][0x40], tail [len=32][p]
    const manual = `0x${hex(1n, 32)}${hex(64n, 32)}${hex(32n, 32)}${p.slice(2)}` as Hex;
    expect(actionHash(1, p)).toBe(keccak256(manual));
  });
  it("params encodings", () => {
    expect(govParams.setThresholds(3, 4)).toBe(`0x${hex(3n, 32)}${hex(4n, 32)}`);
    expect(govParams.pause(true)).toBe(`0x${hex(1n, 32)}`);
    const sf = govParams.setFeed(FEED, { enabled: true, maxObservationAge: 300, heartbeat: 600, maxJumpBps: 1000 });
    expect(sf).toBe(`0x${FEED.slice(2)}${hex(1n, 32)}${hex(300n, 32)}${hex(600n, 32)}${hex(1000n, 32)}`); // static tuple inline
  });
});

describe("classic (EIP-191) signatures", () => {
  const acct = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
  it("digest = keccak(\\x19Ethereum Signed Message:\\n32 || keccak(packed CLASSIC))", () => {
    const inner = keccak256(manualObs(base, "CLASSIC:obs:v1"));
    const prefix = Buffer.from("\x19Ethereum Signed Message:\n32").toString("hex");
    expect(classicDigest(base)).toBe(keccak256(`0x${prefix}${inner.slice(2)}`));
  });
  it("65-byte r||s||v sig recovers the signer", async () => {
    const sig = await signClassic(acct, base);
    expect(hexToBytes(sig).length).toBe(65);
    expect([27, 28]).toContain(hexToBytes(sig)[64]);
    expect(await recoverClassic(base, sig)).toBe(acct.address);
    expect(await recoverClassic({ ...base, roundId: 8n }, sig)).not.toBe(acct.address);
  });
});

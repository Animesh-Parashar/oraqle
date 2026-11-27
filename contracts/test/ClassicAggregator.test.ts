import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { BTC_USD, ETH_USD, FEED_CFG, actors, ecWallet, now, px, signClassicObs } from "./helpers";
import type { ClassicAggregator } from "../typechain-types";

export async function classicFixture() {
  const { reporters } = actors();
  const [owner, other] = await ethers.getSigners();
  const agg = (await ethers.deployContract("ClassicAggregator", [
    reporters.map((r) => r.ec.address),
    3,
    4,
    [ETH_USD, BTC_USD],
    [FEED_CFG, FEED_CFG],
  ])) as unknown as ClassicAggregator;
  return { agg, reporters, owner, other };
}

async function classicObs(agg: ClassicAggregator, wallets: { signMessage(m: Uint8Array): Promise<string> }[], roundId: number, prices: bigint[], feed = ETH_USD) {
  const t = await now();
  return Promise.all(prices.map((p, i) => signClassicObs(agg, wallets[i], i, feed, roundId, p, t)));
}

describe("ClassicAggregator — the ECDSA twin (same rules, classical crypto)", () => {
  it("digest = EIP-191(keccak256(encodePacked('CLASSIC:obs:v1', chainid, this, ...)))", async () => {
    const { agg } = await loadFixture(classicFixture);
    const { chainId } = await ethers.provider.getNetwork();
    const inner = ethers.solidityPacked(
      ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
      ["CLASSIC:obs:v1", chainId, await agg.getAddress(), ETH_USD, 3, px(1), 42],
    );
    expect(await agg.observationMessage(ETH_USD, 3, px(1), 42)).to.equal(inner);
    expect(await agg.observationDigest(ETH_USD, 3, px(1), 42)).to.equal(ethers.hashMessage(ethers.getBytes(ethers.keccak256(inner))));
  });

  it("finalizes rounds from secp256k1 signatures with the same median/bitmap logic", async () => {
    const { agg, reporters } = await loadFixture(classicFixture);
    const obs = await classicObs(agg, reporters.map((r) => r.ec), 1, [px(3001), px(2999), px(3005), px(3000), px(2990)]);
    await expect(agg.transmit(ETH_USD, 1, obs)).to.emit(agg, "RoundFinalized");
    const r = await agg.getRound(ETH_USD, 1);
    expect(r.price).to.equal(px(3000));
    expect(r.signerBitmap).to.equal(0b11111n);
  });

  it("rejects wrong signer, malformed and high-s (malleable) signatures", async () => {
    const { agg, reporters } = await loadFixture(classicFixture);
    const w = reporters.map((r) => r.ec);
    let obs = await classicObs(agg, [w[0], ecWallet("mallory"), w[2]], 1, [px(1), px(1), px(1)]);
    await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(1);
    obs = await classicObs(agg, w, 1, [px(1), px(1), px(1)]);
    obs[0].signature = obs[0].signature.slice(0, 120);
    await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    obs = await classicObs(agg, w, 1, [px(1), px(1), px(1)]);
    const sig = ethers.Signature.from(obs[2].signature);
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highS = ethers.concat([sig.r, ethers.toBeHex(N - BigInt(sig.s), 32), sig.v === 27 ? "0x1c" : "0x1b"]);
    obs[2].signature = highS;
    await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(2);
  });

  it("enforces the same round / ordering / freshness / breaker rules", async () => {
    const { agg, reporters } = await loadFixture(classicFixture);
    const w = reporters.map((r) => r.ec);
    const obs = await classicObs(agg, w, 2, [px(1), px(1), px(1)]);
    await expect(agg.transmit(ETH_USD, 2, obs)).to.be.revertedWithCustomError(agg, "WrongRound");
    const ok = await classicObs(agg, w, 1, [px(3000), px(3000), px(3000)]);
    await expect(agg.transmit(ETH_USD, 1, [ok[1], ok[0], ok[2]])).to.be.revertedWithCustomError(agg, "ReporterIndexesNotStrictlyIncreasing");
    await agg.transmit(ETH_USD, 1, ok);
    const jump = await classicObs(agg, w, 2, [px(9000), px(9000), px(9000)]);
    await expect(agg.transmit(ETH_USD, 2, jump)).to.be.revertedWithCustomError(agg, "JumpNeedsSupermajority");
  });

  it("classical owner administers it (and only the owner)", async () => {
    const { agg, other } = await loadFixture(classicFixture);
    await expect(agg.connect(other).setPaused(true)).to.be.revertedWithCustomError(agg, "NotOwner");
    await expect(agg.setPaused(true)).to.emit(agg, "PausedSet").withArgs(true);
    await expect(agg.connect(other).addReporter(other.address)).to.be.revertedWithCustomError(agg, "NotOwner");
    await agg.addReporter(other.address);
    expect(await agg.reporterCount()).to.equal(6n);
    await agg.setThresholds(2, 3);
    await agg.setFeed(ETH_USD, { ...FEED_CFG, enabled: false });
    await agg.removeReporter(other.address);
    await agg.transferOwnership(other.address);
    expect(await agg.owner()).to.equal(other.address);
  });
});

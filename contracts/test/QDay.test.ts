/**
 * THE Q-DAY SCENARIO.
 *
 * Both twins have the same five reporter ADDRESSES and the same rules. On Q-Day, a quantum
 * attacker recovers the reporters' secp256k1 private keys from their public keys (Shor), which
 * we model by handing the attacker the reporters' ECDSA wallets ("leaked keys", as published in
 * docs/LEAKED_KEYS.md for the demo). The attacker does NOT have the reporters' ML-DSA-87 secret
 * keys: ML-DSA-87 is not broken by Shor.
 *
 *  - ClassicAggregator + qUSD-classic vault: drained (unbacked mint at a fake high price, honest
 *    user liquidated at a fake low price).
 *  - OraqleAggregator + qUSD vault: every forgery path reverts; price and users unaffected.
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { ETH_USD, BTC_USD, FEED_CFG, makeObs, mlSign, now, oraqleFixture, pqKey, px, signClassicObs, transmit, approveIfValid } from "./helpers";
import type { ClassicAggregator, MockERC20, QUSD, QVault } from "../typechain-types";

const E = (v: number | string) => ethers.parseEther(String(v));

async function qdayFixture() {
  const f = await oraqleFixture();
  const [deployer, alice, attacker] = await ethers.getSigners();
  const classic = (await ethers.deployContract("ClassicAggregator", [
    f.reporters.map((r) => r.ec.address),
    3,
    4,
    [ETH_USD, BTC_USD],
    [FEED_CFG, FEED_CFG],
  ])) as unknown as ClassicAggregator;
  const fETH = (await ethers.deployContract("MockERC20", ["Fake ETH", "fETH", 18])) as unknown as MockERC20;
  const mkVault = async (oracle: string, sym: string) => {
    const v = (await ethers.deployContract("QVault", [oracle, ETH_USD, await fETH.getAddress(), 18, 3600, sym, sym])) as unknown as QVault;
    const q = (await ethers.getContractAt("QUSD", await v.qusd())) as unknown as QUSD;
    return { v, q };
  };
  const pq = await mkVault(await f.agg.getAddress(), "qUSD");
  const cl = await mkVault(await classic.getAddress(), "qUSD-classic");
  for (const u of [alice, attacker]) {
    await fETH.mint(u.address, E(100));
    for (const v of [pq.v, cl.v]) await fETH.connect(u).approve(await v.getAddress(), ethers.MaxUint256);
  }

  // Honest round 1 on both twins: ETH = $3000, signed by the real reporters.
  await transmit(f.agg, ETH_USD, 1, await makeObs(f.agg, f.reporters, ETH_USD, 1, [px(3000), px(3001), px(2999), px(3000), px(3000)]));
  const t = await now();
  await classic.transmit(
    ETH_USD,
    1,
    await Promise.all([3000, 3001, 2999, 3000, 3000].map((p, i) => signClassicObs(classic, f.reporters[i].ec, i, ETH_USD, 1, px(p), t))),
  );

  // Alice: an honest, healthy position on both (10 ETH = $30k, 15k debt => 200%).
  for (const v of [pq.v, cl.v]) {
    await v.connect(alice).deposit(E(10));
    await v.connect(alice).mint(E(15000));
  }

  // The attacker has ONLY the leaked secp256k1 keys of the reporters.
  const leaked = f.reporters.map((r) => new ethers.Wallet(r.ec.privateKey));
  return { ...f, classic, fETH, pq, cl, alice, attacker, leaked };
}

describe("Q-Day scenario: leaked reporter secp256k1 keys", () => {
  it("CLASSIC twin is drained: fake $10M price -> unbacked mint; fake $1 -> honest user liquidated", async () => {
    const { classic, cl, fETH, alice, attacker, leaked } = await loadFixture(qdayFixture);
    const forge = async (roundId: number, price: bigint) => {
      const t = await now();
      // all five leaked keys => even the circuit-breaker supermajority is satisfied
      const obs = await Promise.all(leaked.map((w, i) => signClassicObs(classic, w, i, ETH_USD, roundId, price, t)));
      return classic.connect(attacker).transmit(ETH_USD, roundId, obs);
    };

    // (1) ETH = $10,000,000. Attacker deposits 1 fETH and mints ~6.67M qUSD-classic.
    await expect(forge(2, px(10_000_000))).to.emit(classic, "RoundFinalized");
    await cl.v.connect(attacker).deposit(E(1));
    const max = await cl.v.maxMintable(attacker.address);
    expect(max).to.equal(E(10_000_000) * 10_000n / 15_000n);
    await cl.v.connect(attacker).mint(max);
    expect(await cl.q.balanceOf(attacker.address)).to.equal(max);

    // (2) ETH = $1. Alice (honestly 200% collateralised) is now "underwater"; attacker liquidates.
    await expect(forge(3, px(1))).to.emit(classic, "RoundFinalized");
    const [, , h] = await cl.v.positionOf(alice.address);
    expect(h).to.be.lessThan(12000n);
    const before = await fETH.balanceOf(attacker.address);
    await cl.v.connect(attacker).liquidate(alice.address, E(15000));
    const stolen = (await fETH.balanceOf(attacker.address)) - before;
    expect(stolen).to.equal(E(10)); // ALL of Alice's collateral, for 15k of free qUSD-classic

    const [aliceColl] = await cl.v.positionOf(alice.address);
    expect(aliceColl).to.equal(0n);
    // ~6.65M qUSD-classic left in the attacker's hands, backed by 1 fETH (~$3000)
    expect(await cl.q.balanceOf(attacker.address)).to.equal(max - E(15000));
  });

  it("ORAQLE twin holds: every forgery path reverts, price and users unaffected", async () => {
    const { agg, pq, alice, attacker, leaked, reporters } = await loadFixture(qdayFixture);
    const t = await now();
    const fake = px(10_000_000);

    // (a) ECDSA signatures made with the leaked secp256k1 keys
    const ecdsa = await Promise.all(
      leaked.map(async (w, i) => ({
        reporterIndex: i,
        price: fake,
        observedAt: t,
        signature: await w.signMessage(ethers.getBytes(await agg.observationMessage(ETH_USD, 2, fake, t))),
      })),
    );
    await expect(transmit(agg, ETH_USD, 2, ecdsa, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // (b) garbage of the right ML-DSA-87 length
    const garbage = leaked.map((_, i) => ({ reporterIndex: i, price: fake, observedAt: t, signature: ethers.hexlify(ethers.randomBytes(4627)) }));
    await expect(transmit(agg, ETH_USD, 2, garbage, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // (c) REAL ML-DSA-87 signatures, but with the attacker's own keys (he cannot change the
    //     reporters' keys in the chain registry: that needs their keys / proof of possession)
    const own = await Promise.all(
      leaked.map(async (_, i) => ({
        reporterIndex: i,
        price: fake,
        observedAt: t,
        signature: mlSign(pqKey("attacker" + i), await agg.observationMessage(ETH_USD, 2, fake, t)),
      })),
    );
    await expect(transmit(agg, ETH_USD, 2, own, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // (d) replay of the reporters' REAL round-1 signatures into round 2
    const r1 = await makeObs(agg, reporters, ETH_USD, 1, Array(5).fill(px(3000)), undefined, t);
    await expect(transmit(agg, ETH_USD, 2, r1, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // (e) replay of real signatures from another feed (BTC/USD round 2)
    const btc = await makeObs(agg, reporters, BTC_USD, 2, Array(5).fill(fake), undefined, t);
    await expect(transmit(agg, ETH_USD, 2, btc, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // (f) real ML-DSA-87 signatures made for the CLASSIC twin's/other chain's domain
    const foreign = ethers.solidityPacked(
      ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
      ["ORAQLE:obs:v1", 9800, await agg.getAddress(), ETH_USD, 2, fake, t],
    );
    const cross = reporters.slice(0, 3).map((r, i) => ({ reporterIndex: i, price: fake, observedAt: t, signature: mlSign(r.pq, foreign) }));
    for (const [i, o] of cross.entries()) await approveIfValid(ethers.hexlify(reporters[i].pq.publicKey), o.signature, foreign);
    await expect(transmit(agg, ETH_USD, 2, cross, attacker)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);

    // Oraqle's price is untouched; the vault refuses the would-be unbacked mint and Alice is safe.
    expect((await agg.latestRound(ETH_USD)).price).to.equal(px(3000));
    await pq.v.connect(attacker).deposit(E(1));
    await expect(pq.v.connect(attacker).mint(E(1_000_000))).to.be.revertedWithCustomError(pq.v, "BelowMinimumCollateralRatio");
    await expect(pq.v.connect(attacker).liquidate(alice.address, E(1))).to.be.revertedWithCustomError(pq.v, "PositionHealthy").withArgs(20000);
    const [c, d] = await pq.v.positionOf(alice.address);
    expect([c, d]).to.deep.equal([E(10), E(15000)]);
  });

  it("the leaked keys are useless against Oraqle governance too (there is no ECDSA owner)", async () => {
    const { agg, attacker } = await loadFixture(qdayFixture);
    // no owner-style function exists to call with a classical key
    expect(agg.interface.getFunction("owner")).to.equal(null);
    const params = ethers.AbiCoder.defaultAbiCoder().encode(["address"], [attacker.address]);
    const sigs = [0, 1].map((i) => ({ memberIndex: i, signature: ethers.hexlify(ethers.randomBytes(4627)) }));
    await expect(agg.connect(attacker).executeGovernance(1, params, sigs)).to.be.revertedWithCustomError(agg, "BadCouncilSignature");
  });
});

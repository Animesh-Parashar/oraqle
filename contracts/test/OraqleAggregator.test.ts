import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import {
  BTC_USD,
  ETH_USD,
  PQC_KEY_STATUS,
  PQC_VERIFY,
  approveIfValid,
  deployOraqle,
  makeObs,
  mlSign,
  now,
  oraqleFixture,
  pqKey,
  px,
  setCode,
  signObs,
  transmit,
} from "./helpers";
import { mldsa87 } from "@qorechain/pqc";

describe("OraqleAggregator — transmit (ML-DSA-87 observations)", () => {
  describe("observation message (domain separation)", () => {
    it("is abi.encodePacked(tag, chainid, this, feedId, roundId, price, observedAt) — 137 bytes", async () => {
      const { agg } = await loadFixture(oraqleFixture);
      const { chainId } = await ethers.provider.getNetwork();
      const msg = await agg.observationMessage(ETH_USD, 7, px("3012.5"), 1_700_000_000);
      const expected = ethers.solidityPacked(
        ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
        ["ORAQLE:obs:v1", chainId, await agg.getAddress(), ETH_USD, 7, px("3012.5"), 1_700_000_000],
      );
      expect(msg).to.equal(expected);
      expect(ethers.getBytes(msg).length).to.equal(137);
      expect(ethers.toUtf8String(ethers.getBytes(msg).slice(0, 13))).to.equal("ORAQLE:obs:v1");
      expect(await agg.OBSERVATION_DOMAIN()).to.equal("ORAQLE:obs:v1");
    });

    it("negative prices pack as two's-complement int192 (matches viem/ethers encodePacked)", async () => {
      const { agg } = await loadFixture(oraqleFixture);
      const msg = await agg.observationMessage(ETH_USD, 1, -1n, 0);
      expect(ethers.dataSlice(msg, 105, 129)).to.equal("0x" + "ff".repeat(24));
    });
  });

  describe("happy path", () => {
    it("finalizes a 5-observation round with the median (odd), bitmap and events", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const prices = [px(3001), px(2999), px(3005), px(3000), px(2990)];
      const obs = await makeObs(agg, reporters, ETH_USD, 1, prices);
      const [transmitter] = await ethers.getSigners();
      const tx = await transmit(agg, ETH_USD, 1, obs);
      const ts = BigInt((await ethers.provider.getBlock(tx.blockNumber!))!.timestamp);
      await expect(tx)
        .to.emit(agg, "RoundFinalized")
        .withArgs(ETH_USD, 1, px(3000), ts, 0b11111, transmitter.address);
      for (let i = 0; i < 5; i++) {
        await expect(tx).to.emit(agg, "ObservationAccepted").withArgs(ETH_USD, 1, reporters[i].ec.address, prices[i]);
      }
      const [roundId, price, updatedAt] = await agg.latestRound(ETH_USD);
      expect([roundId, price, updatedAt]).to.deep.equal([1n, px(3000), ts]);
      const r = await agg.getRound(ETH_USD, 1);
      expect(r.signerBitmap).to.equal(0b11111n);
      expect(await agg.latestRoundId(ETH_USD)).to.equal(1n);
      expect(await agg.decimals()).to.equal(8n);
    });

    it("uses the mean of the two middle prices for an even count", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(3010), px(3000), px(2990), px(3004)], [0, 1, 3, 4]);
      await transmit(agg, ETH_USD, 1, obs);
      const r = await agg.getRound(ETH_USD, 1);
      expect(r.price).to.equal(px(3002)); // (3000 + 3004) / 2
      expect(r.signerBitmap).to.equal(0b11011n);
    });

    it("accepts exactly `threshold` observations from any subset and chains rounds", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      await transmit(agg, ETH_USD, 1, await makeObs(agg, reporters, ETH_USD, 1, [px(3000), px(3001), px(3002)], [1, 2, 4]));
      await transmit(agg, ETH_USD, 2, await makeObs(agg, reporters, ETH_USD, 2, [px(3010), px(3011), px(3012)], [0, 2, 3]));
      expect((await agg.latestRound(ETH_USD)).roundId).to.equal(2n);
      expect((await agg.getRound(ETH_USD, 1)).price).to.equal(px(3001));
      expect((await agg.getRound(ETH_USD, 2)).price).to.equal(px(3011));
      // feeds are independent
      expect((await agg.latestRound(BTC_USD)).roundId).to.equal(0n);
    });

    it("is permissionless: any account may transmit (it only pays gas)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const [, , stranger] = await ethers.getSigners();
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs, stranger)).to.emit(agg, "RoundFinalized");
    });

    it("accepts an observation stamped up to 30 s in the future (clock drift)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const t = (await now()) + 30n;
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(5), px(5), px(5)], undefined, t);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.emit(agg, "RoundFinalized");
    });

    it("has no classical owner / admin surface", async () => {
      const { agg } = await loadFixture(oraqleFixture);
      const names = agg.interface.fragments.filter((f) => f.type === "function").map((f: any) => f.name);
      for (const n of ["owner", "transferOwnership", "setFeed", "addReporter", "setPaused", "renounceOwnership"]) {
        expect(names).to.not.include(n);
      }
    });
  });

  describe("round / count / ordering rules", () => {
    it("rejects fewer than `threshold` observations", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "NotEnoughObservations").withArgs(2, 3);
    });

    it("rejects duplicate reporter indexes (one reporter counted twice)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const o0 = await signObs(agg, reporters[0].pq, 0, ETH_USD, 1, px(1), await now());
      const o1 = await signObs(agg, reporters[1].pq, 1, ETH_USD, 1, px(1), await now());
      await expect(transmit(agg, ETH_USD, 1, [o0, o1, o1]))
        .to.be.revertedWithCustomError(agg, "ReporterIndexesNotStrictlyIncreasing")
        .withArgs(2);
    });

    it("rejects unsorted reporter indexes", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)], [2, 0, 1]);
      await expect(transmit(agg, ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "ReporterIndexesNotStrictlyIncreasing")
        .withArgs(1);
    });

    it("rejects an unknown reporter index", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1)], [0, 1]);
      obs.push(await signObs(agg, pqKey("outsider"), 5, ETH_USD, 1, px(1), await now()));
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "UnknownReporter").withArgs(5);
    });

    it("rejects a wrong round id (skip, zero) and replay of a finalized round", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs2 = await makeObs(agg, reporters, ETH_USD, 2, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 2, obs2)).to.be.revertedWithCustomError(agg, "WrongRound").withArgs(1, 2);
      const obs0 = await makeObs(agg, reporters, ETH_USD, 0, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 0, obs0)).to.be.revertedWithCustomError(agg, "WrongRound").withArgs(1, 0);
      const obs1 = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await transmit(agg, ETH_USD, 1, obs1);
      // the exact same, valid, transaction again
      await expect(agg.transmit(ETH_USD, 1, obs1)).to.be.revertedWithCustomError(agg, "WrongRound").withArgs(2, 1);
    });

    it("rejects observations for a disabled / unknown feed", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const feed = ethers.keccak256(ethers.toUtf8Bytes("DOGE/USD"));
      const obs = await makeObs(agg, reporters, feed, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, feed, 1, obs)).to.be.revertedWithCustomError(agg, "FeedDisabled").withArgs(feed);
    });
  });

  describe("observation freshness and value", () => {
    it("rejects a stale observation (older than maxObservationAge = 300 s)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const t = await now();
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)], undefined, t);
      await time.increaseTo(t + 300n); // next block = t + 301
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "StaleObservation").withArgs(0, t);
    });

    it("rejects an observation from the future (> now + 30 s)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const t = (await now()) + 120n;
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)], undefined, t);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "ObservationFromFuture").withArgs(0, t);
    });

    it("rejects zero and negative prices", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      let obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), 0n, px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "NonPositivePrice").withArgs(1);
      obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), -5n]);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "NonPositivePrice").withArgs(2);
    });
  });

  describe("reporter key status (pqcKeyStatus)", () => {
    it("rejects a reporter whose key is not registered", async () => {
      const { agg, reporters, reg } = await loadFixture(oraqleFixture);
      await reg.clear(reporters[1].ec.address);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "KeyNotRegistered")
        .withArgs(reporters[1].ec.address);
    });

    it("rejects a key registered WITHOUT proof of possession", async () => {
      const { agg, reporters, reg } = await loadFixture(oraqleFixture);
      await reg.setKey(reporters[2].ec.address, reporters[2].pq.publicKey, false);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      // even though the ML-DSA signature itself is perfectly valid:
      expect(await approveIfValid(ethers.hexlify(reporters[2].pq.publicKey), obs[2].signature, await agg.observationMessage(ETH_USD, 1, obs[2].price, obs[2].observedAt))).to.equal(true);
      await expect(transmit(agg, ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "KeyNotProven")
        .withArgs(reporters[2].ec.address);
    });

    it("rejects a key whose algorithmId is not 1 (ML-DSA-87)", async () => {
      const { agg, reporters, reg } = await loadFixture(oraqleFixture);
      await reg.setRaw(reporters[0].ec.address, true, 2, reporters[0].pq.publicKey, true);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "WrongKeyAlgorithm")
        .withArgs(reporters[0].ec.address, 2);
    });

    it("rejects a registered key with the wrong length", async () => {
      const { agg, reporters, reg } = await loadFixture(oraqleFixture);
      await reg.setRaw(reporters[0].ec.address, true, 1, reporters[0].pq.publicKey.slice(0, 1312), true);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "BadKeyLength")
        .withArgs(reporters[0].ec.address, 1312);
    });

    it("follows on-chain key rotation: old-key signatures die, new-key signatures work", async () => {
      const { agg, reporters, reg } = await loadFixture(oraqleFixture);
      const rotated = pqKey("reporter0-rotated");
      await reg.setKey(reporters[0].ec.address, rotated.publicKey, true);
      const old = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, old)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
      const fresh = [await signObs(agg, rotated, 0, ETH_USD, 1, px(1), await now()), ...old.slice(1)];
      await expect(transmit(agg, ETH_USD, 1, fresh)).to.emit(agg, "RoundFinalized");
    });
  });

  describe("signature forgery and domain separation", () => {
    it("rejects random bytes of the right length", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      obs[1].signature = ethers.hexlify(ethers.randomBytes(4627));
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(1);
    });

    it("rejects a signature of the wrong length (e.g. a 65-byte ECDSA signature)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      obs[0].signature = await reporters[0].ec.signMessage(ethers.getBytes(await agg.observationMessage(ETH_USD, 1, obs[0].price, obs[0].observedAt)));
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    });

    it("rejects a real signature by ANOTHER reporter's key", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      // reporter 4 signs and claims to be reporter 2
      obs[2] = await signObs(agg, reporters[4].pq, 2, ETH_USD, 1, px(1), obs[2].observedAt);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(2);
    });

    it("rejects a tampered price / timestamp under a valid signature", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(3000), px(3000), px(3000)]);
      obs[1].price = px(1);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(1);
      const obs2 = await makeObs(agg, reporters, ETH_USD, 1, [px(3000), px(3000), px(3000)]);
      obs2[0].observedAt -= 1n;
      await expect(transmit(agg, ETH_USD, 1, obs2)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    });

    it("rejects a real signature made for another FEED", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const btc = await makeObs(agg, reporters, BTC_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, btc)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
      await expect(transmit(agg, BTC_USD, 1, btc)).to.emit(agg, "RoundFinalized"); // fine where it belongs
    });

    it("rejects a real signature made for another ROUND (no replay into later rounds)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const r1 = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await transmit(agg, ETH_USD, 1, r1);
      await expect(transmit(agg, ETH_USD, 2, r1)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
      // pre-signing a future round does not help either: it is only valid for that round
      const r5 = await makeObs(agg, reporters, ETH_USD, 5, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 2, r5)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    });

    it("rejects a real signature made for another CHAIN (chainid 9800 vs local)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const t = await now();
      const obs = [];
      for (let i = 0; i < 3; i++) {
        const foreign = ethers.solidityPacked(
          ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
          ["ORAQLE:obs:v1", 9800, await agg.getAddress(), ETH_USD, 1, px(1), t],
        );
        const sig = mlSign(reporters[i].pq, foreign);
        // the precompile mock learns that this tuple is genuinely valid ... for the foreign message
        expect(await approveIfValid(ethers.hexlify(reporters[i].pq.publicKey), sig, foreign)).to.equal(true);
        obs.push({ reporterIndex: i, price: px(1), observedAt: t, signature: sig });
      }
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    });

    it("rejects a real signature made for another CONTRACT (second deployment)", async () => {
      const { agg, reporters, council } = await loadFixture(oraqleFixture);
      const other = await deployOraqle(reporters.map((r) => r.ec.address), council.map((c) => c.ec.address));
      const obsOther = await makeObs(other, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await expect(transmit(agg, ETH_USD, 1, obsOther)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
      await expect(transmit(other, ETH_USD, 1, obsOther)).to.emit(other, "RoundFinalized");
    });

    it("rejects a signature over a message with a different domain tag (e.g. governance)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const t = await now();
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)], undefined, t);
      const msg = ethers.getBytes(await agg.observationMessage(ETH_USD, 1, px(1), t));
      const retagged = ethers.concat([ethers.toUtf8Bytes("ORAQLE:gov:v1"), msg.slice(13)]);
      obs[0].signature = mlSign(reporters[0].pq, retagged);
      await approveIfValid(ethers.hexlify(reporters[0].pq.publicKey), obs[0].signature, retagged);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(0);
    });

    it("sanity: every accepted signature verifies with real ML-DSA-87 off chain", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(7), px(8), px(9)]);
      for (const o of obs) {
        const msg = ethers.getBytes(await agg.observationMessage(ETH_USD, 1, o.price, o.observedAt));
        expect(ethers.getBytes(o.signature).length).to.equal(4627);
        expect(mldsa87.verify(reporters[o.reporterIndex].pq.publicKey, msg, ethers.getBytes(o.signature))).to.equal(true);
      }
    });
  });

  describe("circuit breaker", () => {
    async function withRound1() {
      const f = await oraqleFixture();
      await transmit(f.agg, ETH_USD, 1, await makeObs(f.agg, f.reporters, ETH_USD, 1, [px(3000), px(3000), px(3000)]));
      return f;
    }

    it("lets a move within maxJumpBps (10%) through with `threshold` observations", async () => {
      const { agg, reporters } = await loadFixture(withRound1);
      const obs = await makeObs(agg, reporters, ETH_USD, 2, [px(3300), px(3300), px(3300)]); // exactly +10%
      await expect(transmit(agg, ETH_USD, 2, obs)).to.emit(agg, "RoundFinalized");
    });

    it("requires superThreshold observations for a larger jump", async () => {
      const { agg, reporters } = await loadFixture(withRound1);
      const three = await makeObs(agg, reporters, ETH_USD, 2, [px(2000), px(2000), px(2000)]); // -33%
      await expect(transmit(agg, ETH_USD, 2, three))
        .to.be.revertedWithCustomError(agg, "JumpNeedsSupermajority")
        .withArgs(3333, 3, 4);
      const four = await makeObs(agg, reporters, ETH_USD, 2, [px(2000), px(2000), px(2000), px(2000)]);
      await expect(transmit(agg, ETH_USD, 2, four)).to.emit(agg, "RoundFinalized");
      expect((await agg.latestRound(ETH_USD)).price).to.equal(px(2000));
    });

    it("applies to upward jumps too", async () => {
      const { agg, reporters } = await loadFixture(withRound1);
      const three = await makeObs(agg, reporters, ETH_USD, 2, [px(3301), px(3400), px(3500)]);
      await expect(transmit(agg, ETH_USD, 2, three)).to.be.revertedWithCustomError(agg, "JumpNeedsSupermajority");
    });
  });

  describe("precompile availability (fail closed)", () => {
    it("reverts PrecompileUnavailable when pqcVerify returns empty data (inactive precompile)", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await setCode(PQC_VERIFY, "0x");
      await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "PrecompileUnavailable").withArgs(PQC_VERIFY);
    });

    it("reverts PrecompileUnavailable when pqcKeyStatus returns empty data", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await setCode(PQC_KEY_STATUS, "0x");
      await expect(agg.transmit(ETH_USD, 1, obs))
        .to.be.revertedWithCustomError(agg, "PrecompileUnavailable")
        .withArgs(PQC_KEY_STATUS);
    });

    it("reverts PrecompileUnavailable when a precompile returns a short (non-ABI) answer", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await setCode(PQC_VERIFY, "0x60016000526001601ff3"); // returns the single byte 0x01
      await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "PrecompileUnavailable").withArgs(PQC_VERIFY);
    });

    it("reverts PrecompileCallFailed when a precompile reverts", async () => {
      const { agg, reporters } = await loadFixture(oraqleFixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
      await setCode(PQC_VERIFY, "0x60006000fd"); // revert(0, 0)
      await expect(agg.transmit(ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "PrecompileCallFailed").withArgs(PQC_VERIFY);
    });
  });
});

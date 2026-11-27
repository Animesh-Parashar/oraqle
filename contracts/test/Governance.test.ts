import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  ACTION,
  BTC_USD,
  ETH_USD,
  FEED_CFG,
  approveIfValid,
  deployOraqle,
  ecWallet,
  enc,
  executeGov,
  makeObs,
  mlSign,
  oraqleFixture,
  pqKey,
  px,
  signGov,
  signObs,
  now,
  transmit,
} from "./helpers";

describe("OraqleAggregator — PQ council governance (no owner)", () => {
  async function fixture() {
    const f = await oraqleFixture();
    const c = f.council.map((m, i) => ({ index: i, key: m.pq }));
    return { ...f, c };
  }

  it("governance message = encodePacked(tag, chainid, this, nonce, keccak256(abi.encode(type, params)))", async () => {
    const { agg } = await loadFixture(fixture);
    const { chainId } = await ethers.provider.getNetwork();
    const params = enc.pause(true);
    const h = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint8", "bytes"], [ACTION.PAUSE, params]));
    expect(await agg.actionHash(ACTION.PAUSE, params)).to.equal(h);
    const msg = await agg.governanceMessage(0, ACTION.PAUSE, params);
    expect(msg).to.equal(
      ethers.solidityPacked(["string", "uint256", "address", "uint256", "bytes32"], ["ORAQLE:gov:v1", chainId, await agg.getAddress(), 0, h]),
    );
    expect(ethers.getBytes(msg).length).to.equal(129);
  });

  it("bootstraps council, thresholds and feeds from the constructor", async () => {
    const { agg, council } = await loadFixture(fixture);
    expect(await agg.getCouncil()).to.deep.equal(council.map((c) => c.ec.address));
    expect(await agg.councilThreshold()).to.equal(2n);
    expect(await agg.threshold()).to.equal(3n);
    expect(await agg.superThreshold()).to.equal(4n);
    expect(await agg.getFeedIds()).to.deep.equal([ETH_USD, BTC_USD]);
    expect(await agg.govNonce()).to.equal(0n);
  });

  it("ADD_REPORTER with 2-of-3 real ML-DSA-87 council signatures", async () => {
    const { agg, c, reg } = await loadFixture(fixture);
    const newbie = ecWallet("reporter5");
    await reg.setKey(newbie.address, pqKey("reporter5").publicKey, true);
    const params = enc.address(newbie.address);
    const sigs = await signGov(agg, [c[0], c[2]], ACTION.ADD_REPORTER, params);
    const tx = await executeGov(agg, ACTION.ADD_REPORTER, params, sigs);
    await expect(tx).to.emit(agg, "GovernanceExecuted").withArgs(0, ACTION.ADD_REPORTER, await agg.actionHash(ACTION.ADD_REPORTER, params));
    await expect(tx).to.emit(agg, "ReporterAdded").withArgs(newbie.address, 5);
    expect(await agg.reporterCount()).to.equal(6n);
    expect(await agg.isReporter(newbie.address)).to.equal(true);
    expect(await agg.govNonce()).to.equal(1n);
  });

  it("REMOVE_REPORTER swap-and-pops; indexes move and old indexes stop working", async () => {
    const { agg, c, reporters } = await loadFixture(fixture);
    const params = enc.address(reporters[1].ec.address);
    const tx = await executeGov(agg, ACTION.REMOVE_REPORTER, params, await signGov(agg, [c[0], c[1]], ACTION.REMOVE_REPORTER, params));
    await expect(tx).to.emit(agg, "ReporterRemoved").withArgs(reporters[1].ec.address, 1);
    await expect(tx).to.emit(agg, "ReporterIndexChanged").withArgs(reporters[4].ec.address, 4, 1);
    expect(await agg.getReporters()).to.deep.equal([0, 4, 2, 3].map((i) => reporters[i].ec.address));
    // removed reporter's signatures are useless even at its old index (now R4's slot)
    const t = await now();
    const bad = [
      await signObs(agg, reporters[0].pq, 0, ETH_USD, 1, px(1), t),
      await signObs(agg, reporters[1].pq, 1, ETH_USD, 1, px(1), t),
      await signObs(agg, reporters[2].pq, 2, ETH_USD, 1, px(1), t),
    ];
    await expect(transmit(agg, ETH_USD, 1, bad)).to.be.revertedWithCustomError(agg, "BadSignature").withArgs(1);
    // index 4 no longer exists
    const gone = [bad[0], bad[2], await signObs(agg, reporters[4].pq, 4, ETH_USD, 1, px(1), t)];
    await expect(transmit(agg, ETH_USD, 1, gone)).to.be.revertedWithCustomError(agg, "UnknownReporter").withArgs(4);
    // R4 now signs as index 1
    const good = [bad[0], await signObs(agg, reporters[4].pq, 1, ETH_USD, 1, px(1), t), bad[2]];
    await expect(transmit(agg, ETH_USD, 1, good)).to.emit(agg, "RoundFinalized");
  });

  it("SET_THRESHOLDS updates, and invalid thresholds revert without consuming the nonce", async () => {
    const { agg, c } = await loadFixture(fixture);
    let params = enc.thresholds(4, 5);
    await expect(executeGov(agg, ACTION.SET_THRESHOLDS, params, await signGov(agg, [c[1], c[2]], ACTION.SET_THRESHOLDS, params)))
      .to.emit(agg, "ThresholdsSet")
      .withArgs(4, 5);
    expect(await agg.threshold()).to.equal(4n);
    for (const [t, st] of [
      [0, 3],
      [4, 3],
      [3, 6],
    ]) {
      params = enc.thresholds(t, st);
      await expect(executeGov(agg, ACTION.SET_THRESHOLDS, params, await signGov(agg, [c[0], c[1]], ACTION.SET_THRESHOLDS, params)))
        .to.be.revertedWithCustomError(agg, "InvalidThresholds")
        .withArgs(t, st, 5);
    }
    expect(await agg.govNonce()).to.equal(1n);
  });

  it("REMOVE_REPORTER cannot break the superThreshold <= reporters invariant", async () => {
    const { agg, c, reporters } = await loadFixture(fixture);
    const p1 = enc.address(reporters[0].ec.address);
    await executeGov(agg, ACTION.REMOVE_REPORTER, p1, await signGov(agg, [c[0], c[1]], ACTION.REMOVE_REPORTER, p1));
    const p2 = enc.address(reporters[1].ec.address);
    await expect(executeGov(agg, ACTION.REMOVE_REPORTER, p2, await signGov(agg, [c[0], c[1]], ACTION.REMOVE_REPORTER, p2)))
      .to.be.revertedWithCustomError(agg, "InvalidThresholds")
      .withArgs(3, 4, 3);
  });

  it("SET_FEED disables / adds feeds", async () => {
    const { agg, c, reporters } = await loadFixture(fixture);
    let params = enc.feed(ETH_USD, { ...FEED_CFG, enabled: false });
    await executeGov(agg, ACTION.SET_FEED, params, await signGov(agg, [c[0], c[1]], ACTION.SET_FEED, params));
    const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
    await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "FeedDisabled");
    const SOL = ethers.keccak256(ethers.toUtf8Bytes("SOL/USD"));
    params = enc.feed(SOL, { ...FEED_CFG, maxJumpBps: 2000 });
    await expect(executeGov(agg, ACTION.SET_FEED, params, await signGov(agg, [c[0], c[1]], ACTION.SET_FEED, params)))
      .to.emit(agg, "FeedSet")
      .withArgs(SOL, true, 300, 600, 2000);
    expect(await agg.getFeedIds()).to.deep.equal([ETH_USD, BTC_USD, SOL]);
    params = enc.feed(SOL, { ...FEED_CFG, maxObservationAge: 0 });
    await expect(executeGov(agg, ACTION.SET_FEED, params, await signGov(agg, [c[0], c[1]], ACTION.SET_FEED, params))).to.be.revertedWithCustomError(
      agg,
      "InvalidFeedConfig",
    );
  });

  it("PAUSE stops transmit; governance still works while paused (unpause)", async () => {
    const { agg, c, reporters } = await loadFixture(fixture);
    let params = enc.pause(true);
    await executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params));
    expect(await agg.paused()).to.equal(true);
    const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(1), px(1), px(1)]);
    await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "Paused");
    params = enc.pause(false);
    await executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params));
    await expect(transmit(agg, ETH_USD, 1, obs)).to.emit(agg, "RoundFinalized");
  });

  it("SET_COUNCIL rotates the council; the old council loses power", async () => {
    const { agg, c, reg } = await loadFixture(fixture);
    const newMembers = [0, 1, 2, 3, 4].map((i) => ({ ec: ecWallet("council-v2-" + i), pq: pqKey("council-v2-" + i) }));
    for (const m of newMembers) await reg.setKey(m.ec.address, m.pq.publicKey, true);
    let params = enc.council(newMembers.map((m) => m.ec.address), 3);
    await expect(executeGov(agg, ACTION.SET_COUNCIL, params, await signGov(agg, [c[0], c[2]], ACTION.SET_COUNCIL, params))).to.emit(agg, "CouncilSet");
    expect(await agg.councilThreshold()).to.equal(3n);
    expect(await agg.getCouncil()).to.deep.equal(newMembers.map((m) => m.ec.address));
    expect(await agg.isCouncilMember(newMembers[0].ec.address)).to.equal(true);
    expect(await agg.isCouncilMember((await ethers.getSigners())[0].address)).to.equal(false);
    params = enc.pause(true);
    // old members, at indexes that now belong to new members
    await expect(executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [c[0], c[1], c[2]], ACTION.PAUSE, params)))
      .to.be.revertedWithCustomError(agg, "BadCouncilSignature")
      .withArgs(0);
    const nc = newMembers.map((m, i) => ({ index: i, key: m.pq }));
    await expect(executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [nc[1], nc[3]], ACTION.PAUSE, params)))
      .to.be.revertedWithCustomError(agg, "NotEnoughCouncilSignatures")
      .withArgs(2, 3);
    await executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [nc[1], nc[3], nc[4]], ACTION.PAUSE, params));
    expect(await agg.paused()).to.equal(true);
  });

  it("SET_COUNCIL rejects non-majority thresholds, duplicates and zero addresses", async () => {
    const { agg, c, council } = await loadFixture(fixture);
    const a = council.map((m) => m.ec.address);
    for (const params of [
      enc.council(a, 1), // 1-of-3 is not a majority
      enc.council(a, 4),
      enc.council([a[0], a[0], a[1]], 2),
      enc.council([a[0], ethers.ZeroAddress, a[1]], 2),
      enc.council([], 0),
    ]) {
      await expect(executeGov(agg, ACTION.SET_COUNCIL, params, await signGov(agg, [c[0], c[1]], ACTION.SET_COUNCIL, params))).to.be.revertedWithCustomError(
        agg,
        "InvalidCouncil",
      );
    }
  });

  describe("attacks on governance", () => {
    it("replay: the same council signatures cannot be executed twice (govNonce)", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = enc.pause(true);
      const sigs = await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params);
      await executeGov(agg, ACTION.PAUSE, params, sigs);
      await expect(executeGov(agg, ACTION.PAUSE, params, sigs)).to.be.revertedWithCustomError(agg, "BadCouncilSignature").withArgs(0);
    });

    it("insufficient council signatures", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = enc.pause(true);
      await expect(executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [c[2]], ACTION.PAUSE, params)))
        .to.be.revertedWithCustomError(agg, "NotEnoughCouncilSignatures")
        .withArgs(1, 2);
    });

    it("one member signing twice (duplicate / unsorted memberIndex)", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = enc.pause(true);
      const [s0] = await signGov(agg, [c[0]], ACTION.PAUSE, params);
      await expect(executeGov(agg, ACTION.PAUSE, params, [s0, s0]))
        .to.be.revertedWithCustomError(agg, "CouncilIndexesNotStrictlyIncreasing")
        .withArgs(1);
      const sigs = await signGov(agg, [c[1], c[0]], ACTION.PAUSE, params);
      await expect(executeGov(agg, ACTION.PAUSE, params, sigs)).to.be.revertedWithCustomError(agg, "CouncilIndexesNotStrictlyIncreasing");
    });

    it("unknown member index", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = enc.pause(true);
      const sigs = await signGov(agg, [c[0], { index: 3, key: pqKey("x") }], ACTION.PAUSE, params);
      await expect(executeGov(agg, ACTION.PAUSE, params, sigs)).to.be.revertedWithCustomError(agg, "UnknownCouncilMember").withArgs(3);
    });

    it("signatures approve exactly one (actionType, params): no swapping the payload", async () => {
      const { agg, c, reporters } = await loadFixture(fixture);
      const approvedParams = enc.address(ecWallet("good-reporter").address);
      const sigs = await signGov(agg, [c[0], c[1]], ACTION.ADD_REPORTER, approvedParams);
      const evilParams = enc.address(ecWallet("evil-reporter").address);
      await expect(executeGov(agg, ACTION.ADD_REPORTER, evilParams, sigs)).to.be.revertedWithCustomError(agg, "BadCouncilSignature");
      // same params under a different action type
      await expect(executeGov(agg, ACTION.REMOVE_REPORTER, enc.address(reporters[0].ec.address), sigs)).to.be.revertedWithCustomError(
        agg,
        "BadCouncilSignature",
      );
    });

    it("a non-member's (valid) ML-DSA signature does not count", async () => {
      const { agg, c, reporters } = await loadFixture(fixture);
      const params = enc.pause(true);
      const sigs = await signGov(agg, [c[0], { index: 1, key: reporters[0].pq }], ACTION.PAUSE, params);
      await expect(executeGov(agg, ACTION.PAUSE, params, sigs)).to.be.revertedWithCustomError(agg, "BadCouncilSignature").withArgs(1);
    });

    it("a council member with an unproven key is rejected", async () => {
      const { agg, c, council, reg } = await loadFixture(fixture);
      await reg.setKey(council[1].ec.address, council[1].pq.publicKey, false);
      const params = enc.pause(true);
      await expect(executeGov(agg, ACTION.PAUSE, params, await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params)))
        .to.be.revertedWithCustomError(agg, "KeyNotProven")
        .withArgs(council[1].ec.address);
    });

    it("signatures for another Oraqle deployment (same council, same nonce) do not transfer", async () => {
      const { agg, c, reporters, council } = await loadFixture(fixture);
      const other = await deployOraqle(reporters.map((r) => r.ec.address), council.map((m) => m.ec.address));
      const params = enc.pause(true);
      const sigs = await signGov(other, [c[0], c[1]], ACTION.PAUSE, params);
      for (const [i, s] of sigs.entries()) {
        await approveIfValid(ethers.hexlify(c[i].key.publicKey), s.signature, await other.governanceMessage(0, ACTION.PAUSE, params));
      }
      await expect(executeGov(agg, ACTION.PAUSE, params, sigs)).to.be.revertedWithCustomError(agg, "BadCouncilSignature");
      await expect(executeGov(other, ACTION.PAUSE, params, sigs)).to.emit(other, "GovernanceExecuted");
    });

    it("pre-signed future-nonce approvals are useless until that nonce, and garbage sigs fail", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = enc.pause(true);
      const future = await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params, 1n);
      await expect(executeGov(agg, ACTION.PAUSE, params, future)).to.be.revertedWithCustomError(agg, "BadCouncilSignature");
      const garbage = [0, 1].map((i) => ({ memberIndex: i, signature: ethers.hexlify(ethers.randomBytes(4627)) }));
      await expect(executeGov(agg, ACTION.PAUSE, params, garbage)).to.be.revertedWithCustomError(agg, "BadCouncilSignature").withArgs(0);
      const short = [0, 1].map((i) => ({ memberIndex: i, signature: mlSign(c[i].key, "0x01").slice(0, 200) }));
      await expect(executeGov(agg, ACTION.PAUSE, params, short)).to.be.revertedWithCustomError(agg, "BadCouncilSignature").withArgs(0);
    });

    it("unknown action type reverts", async () => {
      const { agg, c } = await loadFixture(fixture);
      const params = "0x";
      await expect(executeGov(agg, 99, params, await signGov(agg, [c[0], c[1]], 99, params)))
        .to.be.revertedWithCustomError(agg, "UnknownAction")
        .withArgs(99);
    });
  });

  it("constructor validates its bootstrap configuration", async () => {
    const { reporters, council } = await loadFixture(fixture);
    const r = reporters.map((x) => x.ec.address);
    const cm = council.map((x) => x.ec.address);
    const F = await ethers.getContractFactory("OraqleAggregator");
    await expect(F.deploy(r, 3, 6, cm, 2, [], [])).to.be.revertedWithCustomError(F, "InvalidThresholds");
    await expect(F.deploy(r, 3, 4, cm, 1, [], [])).to.be.revertedWithCustomError(F, "InvalidCouncil");
    await expect(F.deploy([r[0], r[0], r[1]], 1, 1, cm, 2, [], [])).to.be.revertedWithCustomError(F, "AlreadyReporter");
    await expect(F.deploy(r, 3, 4, cm, 2, [ETH_USD], [])).to.be.revertedWithCustomError(F, "LengthMismatch");
    const many = Array.from({ length: 17 }, (_, i) => ecWallet("m" + i).address);
    await expect(F.deploy(many, 3, 4, cm, 2, [], [])).to.be.revertedWithCustomError(F, "TooManyReporters");
  });
});

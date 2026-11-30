// Regression tests for the QCAI stage 1 audit findings (docs/AUDIT.md).
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import {
  ACTION,
  ETH_USD,
  deployOraqle,
  ecWallet,
  enc,
  executeGov,
  installPrecompiles,
  makeObs,
  oraqleFixture,
  pqKey,
  px,
  registry,
  signGov,
  syncGovernance,
  transmit,
} from "./helpers";

const INT192_MAX = (1n << 191n) - 1n;

describe("QCAI stage 1 findings (regression)", () => {
  async function fixture() {
    const f = await oraqleFixture();
    const c = f.council.map((m, i) => ({ index: i, key: m.pq }));
    const [, stranger] = await ethers.getSigners();
    return { ...f, c, stranger };
  }

  describe("#1 HIGH: missing access control on executeGovernance", () => {
    it("any account may submit, but only council ML-DSA-87 signatures authorise the action", async () => {
      const { agg, c, stranger } = await loadFixture(fixture);
      const params = enc.pause(true);
      const sigs = await signGov(agg, [c[0], c[1]], ACTION.PAUSE, params);
      await syncGovernance(agg, ACTION.PAUSE, params, sigs);
      // A non-council, non-deployer account relays the council's approval: allowed by design.
      await expect(agg.connect(stranger).executeGovernance(ACTION.PAUSE, params, sigs)).to.emit(agg, "GovernanceExecuted");
      expect(await agg.paused()).to.equal(true);
    });

    it("the same account cannot act on its own: its own proven ML-DSA-87 key does not count", async () => {
      const { agg, reg, stranger } = await loadFixture(fixture);
      const own = pqKey("stranger");
      await reg.setKey(await stranger.getAddress(), own.publicKey, true);
      const params = enc.pause(true);
      const forged = await signGov(agg, [{ index: 0, key: own }, { index: 1, key: own }], ACTION.PAUSE, params);
      await syncGovernance(agg, ACTION.PAUSE, params, forged);
      await expect(agg.connect(stranger).executeGovernance(ACTION.PAUSE, params, forged))
        .to.be.revertedWithCustomError(agg, "BadCouncilSignature").withArgs(0);
      expect(await agg.paused()).to.equal(false);
    });
  });

  describe("#2 MEDIUM: overflow in the circuit-breaker calculation", () => {
    it("handles the largest possible int192 price falling to the smallest unit without overflow", async () => {
      const { agg, reporters } = await loadFixture(fixture);
      await transmit(agg, ETH_USD, 1, await makeObs(agg, reporters, ETH_USD, 1, [INT192_MAX, INT192_MAX, INT192_MAX, INT192_MAX]));
      const three = await makeObs(agg, reporters, ETH_USD, 2, [1n, 1n, 1n]);
      await expect(transmit(agg, ETH_USD, 2, three)).to.be.revertedWithCustomError(agg, "JumpNeedsSupermajority");
      const four = await makeObs(agg, reporters, ETH_USD, 2, [1n, 1n, 1n, 1n]);
      await expect(transmit(agg, ETH_USD, 2, four)).to.emit(agg, "RoundFinalized");
    });

    it("handles the smallest price jumping to the largest int192 without overflow", async () => {
      const { agg, reporters } = await loadFixture(fixture);
      await transmit(agg, ETH_USD, 1, await makeObs(agg, reporters, ETH_USD, 1, [1n, 1n, 1n]));
      const three = await makeObs(agg, reporters, ETH_USD, 2, [INT192_MAX, INT192_MAX, INT192_MAX]);
      await expect(transmit(agg, ETH_USD, 2, three)).to.be.revertedWithCustomError(agg, "JumpNeedsSupermajority");
      const five = await makeObs(agg, reporters, ETH_USD, 2, [INT192_MAX, INT192_MAX, INT192_MAX, INT192_MAX, INT192_MAX]);
      await expect(transmit(agg, ETH_USD, 2, five)).to.emit(agg, "RoundFinalized");
      expect((await agg.latestRound(ETH_USD)).price).to.equal(INT192_MAX);
    });
  });

  describe("#4 LOW: unbounded loop in reporter removal", () => {
    it("the reporter set is capped at 16, and removing the last of 16 stays cheap", async () => {
      await installPrecompiles();
      const reg = await registry();
      const reps = Array.from({ length: 16 }, (_, i) => ({ ec: ecWallet("r16-" + i), pq: pqKey("r16-" + i) }));
      const council = Array.from({ length: 3 }, (_, i) => ({ ec: ecWallet("c16-" + i), pq: pqKey("c16-" + i) }));
      for (const a of [...reps, ...council]) await reg.setKey(a.ec.address, a.pq.publicKey, true);
      const agg = await deployOraqle(reps.map((r) => r.ec.address), council.map((m) => m.ec.address));
      const c = council.map((m, i) => ({ index: i, key: m.pq }));

      // A 17th reporter is refused.
      const extra = ecWallet("r16-extra");
      await reg.setKey(extra.address, pqKey("r16-extra").publicKey, true);
      const addParams = enc.address(extra.address);
      const addSigs = await signGov(agg, [c[0], c[1]], ACTION.ADD_REPORTER, addParams);
      await expect(executeGov(agg, ACTION.ADD_REPORTER, addParams, addSigs)).to.be.revertedWithCustomError(agg, "TooManyReporters");

      // Worst case for the linear search: the reporter at the last index.
      const params = enc.address(reps[15].ec.address);
      const sigs = await signGov(agg, [c[0], c[1]], ACTION.REMOVE_REPORTER, params);
      const rc = await (await executeGov(agg, ACTION.REMOVE_REPORTER, params, sigs)).wait();
      expect(await agg.reporterCount()).to.equal(15n);
      expect(rc!.gasUsed).to.be.lessThan(1_000_000n);
    });
  });

  describe("#4 (stage 2 wording): unbounded loop in council replacement", () => {
    it("the council is capped at 16, so SET_COUNCIL's loops are bounded", async () => {
      await installPrecompiles();
      const reps = Array.from({ length: 5 }, (_, i) => ecWallet("cr-" + i).address);
      const seventeen = Array.from({ length: 17 }, (_, i) => ecWallet("cc-" + i).address);
      const sixteen = seventeen.slice(0, 16);
      const factory = await ethers.getContractFactory("OraqleAggregator");
      await expect(deployOraqle(reps, seventeen, { councilThreshold: 9 })).to.be.revertedWithCustomError(factory, "InvalidCouncil");
      const ok = await deployOraqle(reps, sixteen, { councilThreshold: 9 });
      expect((await ok.getCouncil()).length).to.equal(16);
    });
  });

  describe("#5 INFO: front-running transmit", () => {
    it("whoever submits first, the round is the same; a second submission of the round reverts", async () => {
      const { agg, reporters, stranger } = await loadFixture(fixture);
      const obs = await makeObs(agg, reporters, ETH_USD, 1, [px(3000), px(3001), px(3002)]);
      await expect(transmit(agg, ETH_USD, 1, obs, stranger)).to.emit(agg, "RoundFinalized");
      const r = await agg.latestRoundData(ETH_USD);
      expect(r.price).to.equal(px(3001));
      expect(r.signerBitmap).to.equal(0b111n);
      await expect(transmit(agg, ETH_USD, 1, obs)).to.be.revertedWithCustomError(agg, "WrongRound");
    });
  });
});

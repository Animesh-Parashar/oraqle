import { expect } from "chai";
import { ethers, network } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { BTC_USD, CROSS_VM_BRIDGE, ETH_USD, makeObs, oraqleFixture, px, setCode, transmit } from "./helpers";
import type { MockCrossVmBridge, OraqleNativeMirror } from "../typechain-types";

const RECEIPTS = "qor1xjayq5ev55tkzpml9klxwyshr7gdrha0nurha9jhm0f0gdckksgs3gltw8";

async function mirrorFixture() {
  const f = await oraqleFixture();
  const impl = await ethers.deployContract("MockCrossVmBridge");
  await setCode(CROSS_VM_BRIDGE, await ethers.provider.getCode(await impl.getAddress()));
  const bridge = (await ethers.getContractAt("MockCrossVmBridge", CROSS_VM_BRIDGE)) as unknown as MockCrossVmBridge;
  const mirror = (await ethers.deployContract("OraqleNativeMirror", [
    await f.agg.getAddress(),
    RECEIPTS,
    [ETH_USD, BTC_USD],
    ["ETH/USD", "BTC/USD"],
  ])) as unknown as OraqleNativeMirror;
  return { ...f, bridge, mirror };
}

describe("OraqleNativeMirror — EVM -> Native (CosmWasm) via the CrossVM bridge", () => {
  it("writes the latest round into the receipts contract, once per round", async () => {
    const { agg, reporters, mirror, bridge } = await loadFixture(mirrorFixture);
    await transmit(agg, ETH_USD, 1, await makeObs(agg, reporters, ETH_USD, 1, Array(3).fill(px("3012.05"))));
    const note = "ORAQLE ETH/USD r1 3012.05000000";
    await expect(mirror.mirror(ETH_USD)).to.emit(mirror, "Mirrored").withArgs(ETH_USD, 1, px("3012.05"), note, ethers.toUtf8Bytes('{"ok":true}'));
    expect(await bridge.lastVm()).to.equal(1n);
    expect(await bridge.lastContract()).to.equal(RECEIPTS);
    expect(ethers.toUtf8String(await bridge.lastPayload())).to.equal(`{"record":{"note":"${note}"}}`);
    await expect(mirror.mirror(ETH_USD)).to.be.revertedWithCustomError(mirror, "NoNewRound").withArgs(ETH_USD, 1);
  });

  it("formats small prices with 8 zero-padded decimals", async () => {
    const { agg, reporters, mirror, bridge } = await loadFixture(mirrorFixture);
    await transmit(agg, BTC_USD, 1, await makeObs(agg, reporters, BTC_USD, 1, Array(3).fill(5n)));
    await mirror.mirror(BTC_USD);
    expect(ethers.toUtf8String(await bridge.lastPayload())).to.equal('{"record":{"note":"ORAQLE BTC/USD r1 0.00000005"}}');
  });

  it("reverts BridgeNotActive when the bridge precompile returns empty data", async () => {
    const { agg, reporters, mirror } = await loadFixture(mirrorFixture);
    await transmit(agg, ETH_USD, 1, await makeObs(agg, reporters, ETH_USD, 1, Array(3).fill(px(1))));
    await setCode(CROSS_VM_BRIDGE, "0x");
    await expect(mirror.mirror(ETH_USD)).to.be.revertedWithCustomError(mirror, "BridgeNotActive");
  });

  it("rejects unknown feeds, feeds without rounds and unsafe labels", async () => {
    const { agg, mirror } = await loadFixture(mirrorFixture);
    const X = ethers.keccak256(ethers.toUtf8Bytes("X"));
    await expect(mirror.mirror(X)).to.be.revertedWithCustomError(mirror, "UnknownFeed");
    await expect(mirror.mirror(ETH_USD)).to.be.revertedWithCustomError(mirror, "NoNewRound").withArgs(ETH_USD, 0);
    const F = await ethers.getContractFactory("OraqleNativeMirror");
    await expect(F.deploy(await agg.getAddress(), RECEIPTS, [X], ['ETH"}}']))
      .to.be.revertedWithCustomError(F, "BadLabel");
  });
});

import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { BTC_USD, ETH_USD, makeObs, oraqleFixture, px, transmit } from "./helpers";
import type { MockERC20, OraqleAggregator, QUSD, QVault } from "../typechain-types";

const E = (v: number | string) => ethers.parseEther(String(v));

export async function vaultFixture() {
  const f = await oraqleFixture();
  const [deployer, alice, bob, carol] = await ethers.getSigners();
  const fETH = (await ethers.deployContract("MockERC20", ["Fake ETH", "fETH", 18])) as unknown as MockERC20;
  const vault = (await ethers.deployContract("QVault", [
    await f.agg.getAddress(),
    ETH_USD,
    await fETH.getAddress(),
    18,
    3600,
    "Oraqle USD",
    "qUSD",
  ])) as unknown as QVault;
  const qusd = (await ethers.getContractAt("QUSD", await vault.qusd())) as unknown as QUSD;
  for (const u of [alice, bob, carol]) {
    await fETH.mint(u.address, E(1000));
    await fETH.connect(u).approve(await vault.getAddress(), ethers.MaxUint256);
  }
  await transmit(f.agg, ETH_USD, 1, await makeObs(f.agg, f.reporters, ETH_USD, 1, [px(3000), px(3000), px(3000)]));
  return { ...f, deployer, alice, bob, carol, fETH, vault, qusd };
}

/** Push a new Oraqle round at `price` with `n` real ML-DSA-87 observations. */
async function setPrice(agg: OraqleAggregator, reporters: any[], price: number, n = 4) {
  const roundId = (await agg.latestRoundId(ETH_USD)) + 1n;
  await transmit(agg, ETH_USD, roundId, await makeObs(agg, reporters, ETH_USD, roundId, Array(n).fill(px(price))));
}

describe("QVault + QUSD — CDP on an Oraqle feed", () => {
  it("deploys its own QUSD with the vault as the only minter", async () => {
    const { vault, qusd, alice } = await loadFixture(vaultFixture);
    expect(await qusd.vault()).to.equal(await vault.getAddress());
    expect(await qusd.decimals()).to.equal(18n);
    expect(await qusd.symbol()).to.equal("qUSD");
    await expect(qusd.connect(alice).mint(alice.address, 1)).to.be.revertedWithCustomError(qusd, "OnlyVault");
    await expect(qusd.connect(alice).burn(alice.address, 0)).to.be.revertedWithCustomError(qusd, "OnlyVault");
  });

  it("deposit -> mint up to 150% MCR, not a wei more", async () => {
    const { vault, qusd, alice } = await loadFixture(vaultFixture);
    await expect(vault.connect(alice).deposit(E(10))).to.emit(vault, "Deposited").withArgs(alice.address, E(10));
    expect(await vault.collateralValueUsd(alice.address)).to.equal(E(30000));
    expect(await vault.maxMintable(alice.address)).to.equal(E(20000));
    await expect(vault.connect(alice).mint(E(20000) + 1n)).to.be.revertedWithCustomError(vault, "BelowMinimumCollateralRatio");
    await vault.connect(alice).mint(E(20000));
    expect(await qusd.balanceOf(alice.address)).to.equal(E(20000));
    const [c, d, h] = await vault.positionOf(alice.address);
    expect([c, d, h]).to.deep.equal([E(10), E(20000), 15000n]);
    expect(await vault.totalDebt()).to.equal(E(20000));
  });

  it("withdraw must keep the position >= MCR; repay frees collateral", async () => {
    const { vault, fETH, alice } = await loadFixture(vaultFixture);
    await vault.connect(alice).deposit(E(10));
    await vault.connect(alice).mint(E(15000));
    await expect(vault.connect(alice).withdraw(E(3))).to.be.revertedWithCustomError(vault, "BelowMinimumCollateralRatio");
    await vault.connect(alice).withdraw(E("2.5")); // 7.5 ETH * 3000 = 22,500 = 150% of 15,000
    await expect(vault.connect(alice).repay(E(15001))).to.be.revertedWithCustomError(vault, "RepayExceedsDebt");
    await expect(vault.connect(alice).repay(E(15000))).to.emit(vault, "Repaid");
    await vault.connect(alice).withdraw(E("7.5"));
    expect(await fETH.balanceOf(alice.address)).to.equal(E(1000));
    const [c, d, h] = await vault.positionOf(alice.address);
    expect([c, d, h]).to.deep.equal([0n, 0n, ethers.MaxUint256]);
    await expect(vault.connect(alice).withdraw(1)).to.be.revertedWithCustomError(vault, "InsufficientCollateral");
    await expect(vault.connect(alice).deposit(0)).to.be.revertedWithCustomError(vault, "ZeroAmount");
  });

  it("refuses to mint/withdraw/liquidate on a stale price (maxStale = 3600 s)", async () => {
    const { vault, alice, bob } = await loadFixture(vaultFixture);
    await vault.connect(alice).deposit(E(10));
    await vault.connect(alice).mint(E(1000));
    await time.increase(3601);
    await expect(vault.connect(alice).mint(E(1))).to.be.revertedWithCustomError(vault, "StalePrice");
    await expect(vault.connect(alice).withdraw(E(1))).to.be.revertedWithCustomError(vault, "StalePrice");
    await expect(vault.connect(bob).liquidate(alice.address, E(1))).to.be.revertedWithCustomError(vault, "StalePrice");
    // repay and deposit never need a price
    await vault.connect(alice).repay(E(1000));
    await vault.connect(alice).withdraw(E(10));
  });

  it("refuses to mint against a feed that never reported", async () => {
    const { agg, fETH, alice } = await loadFixture(vaultFixture);
    const v = (await ethers.deployContract("QVault", [await agg.getAddress(), BTC_USD, await fETH.getAddress(), 18, 3600, "x", "x"])) as unknown as QVault;
    await fETH.connect(alice).approve(await v.getAddress(), ethers.MaxUint256);
    await v.connect(alice).deposit(E(1));
    await expect(v.connect(alice).mint(1)).to.be.revertedWithCustomError(v, "InvalidPrice");
  });

  it("liquidates below 120% with a 10% bonus, and only below 120%", async () => {
    const { agg, reporters, vault, qusd, fETH, alice, bob } = await loadFixture(vaultFixture);
    await vault.connect(alice).deposit(E(10));
    await vault.connect(alice).mint(E(20000));
    await vault.connect(bob).deposit(E(100));
    await vault.connect(bob).mint(E(50000));

    await setPrice(agg, reporters, 2400); // -20%: needs the 4-signer supermajority
    await expect(vault.connect(bob).liquidate(alice.address, E(1000)))
      .to.be.revertedWithCustomError(vault, "PositionHealthy")
      .withArgs(12000);

    await setPrice(agg, reporters, 2300, 3); // -4.2%
    const before = await fETH.balanceOf(bob.address);
    const seize = (E(11000) * 10n ** 8n) / px(2300); // 10,000 qUSD * 110% / $2300
    await expect(vault.connect(bob).liquidate(alice.address, E(10000)))
      .to.emit(vault, "Liquidated")
      .withArgs(alice.address, bob.address, E(10000), seize, px(2300));
    expect((await fETH.balanceOf(bob.address)) - before).to.equal(seize);
    expect(await qusd.balanceOf(bob.address)).to.equal(E(40000));
    const [c, d] = await vault.positionOf(alice.address);
    expect(c).to.equal(E(10) - seize);
    expect(d).to.equal(E(10000));
  });

  it("caps the seizure at the user's collateral when underwater", async () => {
    const { agg, reporters, vault, alice, bob } = await loadFixture(vaultFixture);
    await vault.connect(alice).deposit(E(10));
    await vault.connect(alice).mint(E(20000));
    await vault.connect(bob).deposit(E(100));
    await vault.connect(bob).mint(E(50000));
    await setPrice(agg, reporters, 1000, 5);
    await vault.connect(bob).liquidate(alice.address, E(20000));
    const [c, d] = await vault.positionOf(alice.address);
    expect([c, d]).to.deep.equal([0n, 0n]);
    await expect(vault.connect(bob).liquidate(alice.address, 1)).to.be.revertedWithCustomError(vault, "RepayExceedsDebt");
  });

  it("checks token return values (false => revert) and accepts no-return tokens", async () => {
    const { vault, fETH, alice } = await loadFixture(vaultFixture);
    await fETH.setMode(1);
    await expect(vault.connect(alice).deposit(E(1))).to.be.revertedWithCustomError(vault, "TransferFailed");
    await fETH.setMode(2);
    await vault.connect(alice).deposit(E(1));
    await vault.connect(alice).withdraw(E(1));
    expect(await fETH.balanceOf(alice.address)).to.equal(E(1000));
  });

  it("rejects an oracle with the wrong decimals", async () => {
    const { fETH } = await loadFixture(vaultFixture);
    const F = await ethers.getContractFactory("QVault");
    // MockERC20 with 18 decimals stands in for a feed with decimals() != 8
    await expect(F.deploy(await fETH.getAddress(), ETH_USD, await fETH.getAddress(), 18, 3600, "x", "x")).to.be.revertedWithCustomError(F, "BadOracleDecimals");
  });
});

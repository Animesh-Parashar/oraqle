import { describe, expect, it } from "vitest";
import { role, ROLES } from "../src/accounts.js";

const HH = "test test test test test test test test test test test junk";
describe("accounts", () => {
  it("HD m/44'/60'/0'/0/i matches the well-known hardhat vectors", async () => {
    expect((await role("deployer", HH)).acc.evm).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect((await role("transmitter", HH)).acc.evm).toBe("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    const r = await role("R0", HH);
    expect(r.evm.address).toBe(r.acc.evm);
    expect(r.acc.cosmos.startsWith("qor1")).toBe(true);
    expect(r.acc.pqc.publicKey.length).toBe(2592);
  });
  it("demo roles by HD index", () => {
    expect(ROLES.map((r) => r.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

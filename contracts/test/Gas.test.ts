/**
 * Gas report for `transmit` with 3 / 4 / 5 ML-DSA-87 observations (+ governance).
 *
 * Hardhat runs MOCK precompiles. To report a realistic on-chain number we measure:
 *   exec      = execution gas of transmit (GasProbe.measure, via eth_call)
 *   mocks     = what the two mocks cost per observation (GasProbe.probe)
 * and substitute the documented QoreChain precompile prices:
 *   pqcVerify    25,000 + 8 gas per input byte  (input = ABI-encoded pubkey+sig+msg = 7,588 B)
 *   pqcKeyStatus 2,500 flat
 * Total = max(21,000 + calldata(4/16 per zero/non-zero byte) + exec', EIP-7623 floor
 *             21,000 + 10 * (zero + 4 * non-zero)).  ML-DSA signatures are incompressible
 * random-looking bytes, so calldata dominates and the Prague floor is what you actually pay.
 */
import { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { ACTION, ETH_USD, PQC_KEY_STATUS, PQC_VERIFY, enc, executeGov, makeObs, oraqleFixture, px, signGov, syncVerifier } from "./helpers";
import { writeFileSync } from "fs";
import path from "path";

function calldataCost(data: string) {
  const b = ethers.getBytes(data);
  const zero = b.filter((x) => x === 0).length;
  const nz = b.length - zero;
  return { bytes: b.length, standard: 21_000n + BigInt(4 * zero + 16 * nz), floor: 21_000n + BigInt(10 * (zero + 4 * nz)) };
}
const max = (a: bigint, b: bigint) => (a > b ? a : b);

describe("Gas report", () => {
  it("transmit with 3/4/5 observations and executeGovernance with 2 council sigs", async () => {
    const { agg, reporters, council } = await loadFixture(oraqleFixture);
    const probe = await ethers.deployContract("GasProbe");
    const iface = new ethers.Interface([
      "function pqcVerify(bytes,bytes,bytes) view returns (bool)",
      "function pqcKeyStatus(address) view returns (bool,uint8,bytes,bool)",
    ]);
    const rows: any[] = [];
    let round = 1n;
    for (const n of [3, 4, 5]) {
      const obs = await makeObs(agg, reporters, ETH_USD, round, Array(n).fill(px(3000)));
      await syncVerifier(agg, ETH_USD, round, obs);
      const data = agg.interface.encodeFunctionData("transmit", [ETH_USD, round, obs]);
      const execMock = await probe.measure.staticCall(await agg.getAddress(), data);
      const msg = await agg.observationMessage(ETH_USD, round, obs[0].price, obs[0].observedAt);
      const [mockV, vLen] = await probe.probe(PQC_VERIFY, iface.encodeFunctionData("pqcVerify", [reporters[0].pq.publicKey, obs[0].signature, msg]));
      const [mockK] = await probe.probe(PQC_KEY_STATUS, iface.encodeFunctionData("pqcKeyStatus", [reporters[0].ec.address]));
      const realPerObs = 25_000n + 8n * vLen + 2_500n;
      const execReal = execMock - BigInt(n) * (mockV + mockK) + BigInt(n) * realPerObs;
      const cd = calldataCost(data);
      const rc = (await (await agg.transmit(ETH_USD, round, obs)).wait())!;
      rows.push({
        tx: `transmit ${n} obs`,
        calldataBytes: cd.bytes,
        hardhatGasUsed: Number(rc.gasUsed),
        execGasWithRealPrecompiles: Number(execReal),
        eip7623Floor: Number(cd.floor),
        estimatedOnChainGas: Number(max(cd.standard + execReal, cd.floor)),
      });
      round++;
    }
    const c = council.map((m, i) => ({ index: i, key: m.pq }));
    const params = enc.thresholds(3, 4);
    const sigs = await signGov(agg, [c[0], c[1]], ACTION.SET_THRESHOLDS, params);
    const gdata = agg.interface.encodeFunctionData("executeGovernance", [ACTION.SET_THRESHOLDS, params, sigs]);
    const grc = (await (await executeGov(agg, ACTION.SET_THRESHOLDS, params, sigs)).wait())!;
    const gcd = calldataCost(gdata);
    rows.push({ tx: "executeGovernance 2 sigs", calldataBytes: gcd.bytes, hardhatGasUsed: Number(grc.gasUsed), eip7623Floor: Number(gcd.floor) });
    console.log("\n      Gas (hardhat w/ mock precompiles) and on-chain estimate with real precompile prices:");
    console.table(rows);
    writeFileSync(path.join(__dirname, "..", "gas-report.json"), JSON.stringify(rows, null, 2) + "\n");
  });
});

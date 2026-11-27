/**
 * Read-only smoke test of the LIVE QoreChain PQC precompiles (no keys, no gas: eth_call only).
 *   npx hardhat run scripts/check-precompile.ts --network diana
 * Signs a 137-byte Oraqle-shaped message with a fresh ML-DSA-87 key (@qorechain/pqc) and asks
 * pqcVerify (0x…0a01) to verify it, then a 1-bit-tampered message and signature. Confirms that the
 * precompile verifies RAW message bytes with an empty context, exactly what OraqleAggregator relies on.
 */
import { ethers } from "hardhat";
import { mldsa87 } from "@qorechain/pqc";

const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const iface = new ethers.Interface(["function pqcVerify(bytes,bytes,bytes) view returns (bool)"]);

async function verify(pk: Uint8Array, sig: Uint8Array, msg: Uint8Array) {
  const ret = await ethers.provider.call({ to: PQC_VERIFY, data: iface.encodeFunctionData("pqcVerify", [pk, sig, msg]) });
  if (ret === "0x") return "INACTIVE (empty return)";
  return String(iface.decodeFunctionResult("pqcVerify", ret)[0]);
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  const k = mldsa87.keygen(ethers.getBytes(ethers.id("oraqle precompile smoke test")));
  const msg = ethers.getBytes(
    ethers.solidityPacked(
      ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
      ["ORAQLE:obs:v1", chainId, ethers.ZeroAddress, ethers.id("ETH/USD"), 1, 300000000000n, 1700000000],
    ),
  );
  const sig = mldsa87.sign(k.secretKey, msg);
  const badMsg = Uint8Array.from(msg);
  badMsg[136] ^= 1;
  const badSig = Uint8Array.from(sig);
  badSig[100] ^= 1;
  console.log(`chainId ${chainId}; pk ${k.publicKey.length} B, sig ${sig.length} B, msg ${msg.length} B`);
  console.log("valid signature     ->", await verify(k.publicKey, sig, msg));
  console.log("tampered message    ->", await verify(k.publicKey, sig, badMsg));
  console.log("tampered signature  ->", await verify(k.publicKey, badSig, msg));
  const gas = await ethers.provider.estimateGas({ to: PQC_VERIFY, data: iface.encodeFunctionData("pqcVerify", [k.publicKey, sig, msg]) }).catch((e) => `n/a (${e.shortMessage ?? e.message})`);
  console.log("estimateGas(pqcVerify call) ->", String(gas));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

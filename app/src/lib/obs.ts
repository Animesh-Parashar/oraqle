import { encodePacked, type Address, type Hex } from "viem";
import { CHAIN_ID } from "../config";

export const OBS_PREFIX = "ORAQLE:obs:v1";

/** Byte-exact mirror of OraqleAggregator.observationMessage. */
export function observationMessage(aggregator: Address, feedId: Hex, roundId: bigint, price: bigint, observedAt: bigint, chainId = CHAIN_ID): Hex {
  return encodePacked(
    ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
    [OBS_PREFIX, BigInt(chainId), aggregator, feedId, roundId, price, observedAt],
  );
}

/** Field layout of the 137-byte message, for the annotated hex view. */
export const OBS_LAYOUT = [
  { name: "domain", bytes: 13, note: '"ORAQLE:obs:v1"' },
  { name: "chainid", bytes: 32, note: "uint256 · 9800" },
  { name: "aggregator", bytes: 20, note: "address" },
  { name: "feedId", bytes: 32, note: "bytes32 keccak(feed)" },
  { name: "roundId", bytes: 8, note: "uint64" },
  { name: "price", bytes: 24, note: "int192 · 8 dec" },
  { name: "observedAt", bytes: 8, note: "uint64 unix" },
] as const;

export function splitMessage(msg: Hex) {
  let off = 2;
  return OBS_LAYOUT.map((f) => {
    const hex = msg.slice(off, off + f.bytes * 2);
    off += f.bytes * 2;
    return { ...f, hex };
  });
}

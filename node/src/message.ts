/**
 * Byte-exact message packing (see contracts/README.md, "Signed messages") and signing helpers.
 *
 *   observation  = abi.encodePacked("ORAQLE:obs:v1", uint256 chainid, address aggregator, bytes32 feedId,
 *                                   uint64 roundId, int192 price, uint64 observedAt)        (ML-DSA-87, raw bytes)
 *   gov          = abi.encodePacked("ORAQLE:gov:v1", uint256 chainid, address aggregator, uint256 govNonce,
 *                                   bytes32 actionHash)                                      (ML-DSA-87, raw bytes)
 *   actionHash   = keccak256(abi.encode(uint8 actionType, bytes params))
 *   classic      = EIP-191(keccak256(abi.encodePacked("CLASSIC:obs:v1", chainid, classic, feedId, roundId, price, observedAt)))
 */
import { mldsa87 } from "@qorechain/pqc";
import {
  bytesToHex, encodeAbiParameters, encodePacked, hashMessage, hexToBytes, keccak256, recoverAddress,
  type Address, type Hex,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";

export const OBS_DOMAIN = "ORAQLE:obs:v1";
export const GOV_DOMAIN = "ORAQLE:gov:v1";
export const CLASSIC_DOMAIN = "CLASSIC:obs:v1";
export const MLDSA87_PK_BYTES = 2592;
export const MLDSA87_SIG_BYTES = 4627;

const INT192_MIN = -(1n << 191n);
const INT192_MAX = (1n << 191n) - 1n;
const U64_MAX = (1n << 64n) - 1n;

function checkObs(roundId: bigint, price: bigint, observedAt: bigint) {
  if (roundId < 0n || roundId > U64_MAX) throw new RangeError("roundId out of uint64");
  if (observedAt < 0n || observedAt > U64_MAX) throw new RangeError("observedAt out of uint64");
  if (price < INT192_MIN || price > INT192_MAX) throw new RangeError("price out of int192");
}

export interface ObsFields {
  chainId: bigint | number;
  aggregator: Address;
  feedId: Hex;
  roundId: bigint;
  price: bigint;
  observedAt: bigint;
}

/** The exact bytes `OraqleAggregator.observationMessage` returns. 13+32+20+32+8+24+8 = 137 bytes. */
export function observationMessage(o: ObsFields): Hex {
  checkObs(o.roundId, o.price, o.observedAt);
  return encodePacked(
    ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
    [OBS_DOMAIN, BigInt(o.chainId), o.aggregator, o.feedId, o.roundId, o.price, o.observedAt],
  );
}

export function classicObservationHash(o: ObsFields): Hex {
  checkObs(o.roundId, o.price, o.observedAt);
  return keccak256(encodePacked(
    ["string", "uint256", "address", "bytes32", "uint64", "int192", "uint64"],
    [CLASSIC_DOMAIN, BigInt(o.chainId), o.aggregator, o.feedId, o.roundId, o.price, o.observedAt],
  ));
}

/** keccak256("\x19Ethereum Signed Message:\n32" || inner) — what ClassicAggregator ecrecovers. */
export function classicDigest(o: ObsFields): Hex {
  return hashMessage({ raw: classicObservationHash(o) });
}

/** 65-byte r||s||v (v = 27/28) EIP-191 signature over the classic observation hash. */
export async function signClassic(account: PrivateKeyAccount, o: ObsFields): Promise<Hex> {
  return account.signMessage({ message: { raw: classicObservationHash(o) } });
}

export async function recoverClassic(o: ObsFields, sig: Hex): Promise<Address> {
  return recoverAddress({ hash: classicDigest(o), signature: sig });
}

// ---- governance -----------------------------------------------------------------

export enum GovAction {
  ADD_REPORTER = 1,
  REMOVE_REPORTER = 2,
  SET_THRESHOLDS = 3,
  SET_FEED = 4,
  PAUSE = 5,
  SET_COUNCIL = 6,
}

export interface FeedConfig { enabled: boolean; maxObservationAge: number; heartbeat: number; maxJumpBps: number }
const FEED_CONFIG_TUPLE = {
  type: "tuple",
  components: [
    { name: "enabled", type: "bool" },
    { name: "maxObservationAge", type: "uint32" },
    { name: "heartbeat", type: "uint32" },
    { name: "maxJumpBps", type: "uint16" },
  ],
} as const;

/** ABI-encoded `params` for each governance action (abi.encode of the action's arguments). */
export const govParams = {
  addReporter: (a: Address) => encodeAbiParameters([{ type: "address" }], [a]),
  removeReporter: (a: Address) => encodeAbiParameters([{ type: "address" }], [a]),
  setThresholds: (t: number, s: number) => encodeAbiParameters([{ type: "uint8" }, { type: "uint8" }], [t, s]),
  setFeed: (feedId: Hex, c: FeedConfig) => encodeAbiParameters([{ type: "bytes32" }, FEED_CONFIG_TUPLE], [feedId, c]),
  pause: (p: boolean) => encodeAbiParameters([{ type: "bool" }], [p]),
  setCouncil: (members: Address[], t: number) => encodeAbiParameters([{ type: "address[]" }, { type: "uint8" }], [members, t]),
};

export function actionHash(actionType: number, params: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "uint8" }, { type: "bytes" }], [actionType, params]));
}

export function govMessage(g: { chainId: bigint | number; aggregator: Address; govNonce: bigint; actionHash: Hex }): Hex {
  return encodePacked(
    ["string", "uint256", "address", "uint256", "bytes32"],
    [GOV_DOMAIN, BigInt(g.chainId), g.aggregator, g.govNonce, g.actionHash],
  );
}

// ---- ML-DSA-87 ----------------------------------------------------------------------

/** Deterministic ML-DSA-87 signature over the raw message bytes, empty context (what pqcVerify checks). */
export function mldsaSign(secretKey: Uint8Array, message: Hex | Uint8Array): Hex {
  const m = typeof message === "string" ? hexToBytes(message) : message;
  if (new TextDecoder().decode(m.slice(0, 10)) === "qorechain-") throw new Error("reserved qorechain- prefix");
  const sig = mldsa87.sign(secretKey, m);
  if (sig.length !== MLDSA87_SIG_BYTES) throw new Error(`unexpected ML-DSA-87 sig length ${sig.length}`);
  return bytesToHex(sig);
}

export function mldsaVerify(publicKey: Uint8Array | Hex, message: Hex | Uint8Array, sig: Hex | Uint8Array): boolean {
  const pk = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
  const m = typeof message === "string" ? hexToBytes(message) : message;
  const s = typeof sig === "string" ? hexToBytes(sig) : sig;
  try { return mldsa87.verify(pk, m, s); } catch { return false; }
}

/** Short fingerprint of a PQ pubkey (keccak256 hex), as reported in observations. */
export const pubkeyHash = (pk: Uint8Array | Hex): Hex => keccak256(typeof pk === "string" ? pk : bytesToHex(pk));


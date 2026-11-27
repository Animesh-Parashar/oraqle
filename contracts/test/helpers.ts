/**
 * Test harness for Oraqle.
 *
 * Hardhat's EVM has no ML-DSA-87 precompile, so we install two mocks with `hardhat_setCode`:
 *   0x…0a02 MockPqcKeyStatus — the chain's PQ key registry (setKey / setRaw)
 *   0x…0a01 MockPqcVerify    — answers true ONLY for (pubkey, sig, msg) tuples pre-approved here
 *
 * The approval step (`syncVerifier` / `syncGovernance`) is the important part: before every
 * transmit / executeGovernance, the harness reads the exact message bytes FROM THE CONTRACT
 * (`observationMessage` / `governanceMessage`), reads the signer's key FROM THE REGISTRY MOCK, and
 * runs REAL ML-DSA-87 verification (`@qorechain/pqc` mldsa87.verify). Only tuples that verify are
 * approved. So every signature the contract accepts in these tests is a genuine ML-DSA-87
 * signature over the contract-produced bytes, and every forged / mis-domained one is rejected —
 * the mock is an off-chain-evaluated stand-in for the real precompile, not a rubber stamp.
 */
import { ethers, network } from "hardhat";
import { mldsa87 } from "@qorechain/pqc";
import type { AddressLike, BigNumberish, Signer } from "ethers";
import type {
  MockPqcKeyStatus,
  MockPqcVerify,
  OraqleAggregator,
  ClassicAggregator,
} from "../typechain-types";

export const PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
export const PQC_KEY_STATUS = "0x0000000000000000000000000000000000000a02";
export const CROSS_VM_BRIDGE = "0x0000000000000000000000000000000000000901";

export const ETH_USD = ethers.keccak256(ethers.toUtf8Bytes("ETH/USD"));
export const BTC_USD = ethers.keccak256(ethers.toUtf8Bytes("BTC/USD"));
export const FEED_CFG = { enabled: true, maxObservationAge: 300, heartbeat: 600, maxJumpBps: 1000 };

export const ACTION = {
  ADD_REPORTER: 1,
  REMOVE_REPORTER: 2,
  SET_THRESHOLDS: 3,
  SET_FEED: 4,
  PAUSE: 5,
  SET_COUNCIL: 6,
} as const;

/** 8-decimal price from a JS number / string. */
export const px = (v: number | string) => ethers.parseUnits(String(v), 8);

// ------------------------------------------------------------------ PQ keys

export interface PqKey {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}
const keyCache = new Map<string, PqKey>();
/** Deterministic ML-DSA-87 keypair from a label (seed = keccak256(label)). */
export function pqKey(label: string): PqKey {
  let k = keyCache.get(label);
  if (!k) {
    k = mldsa87.keygen(ethers.getBytes(ethers.keccak256(ethers.toUtf8Bytes("oraqle-test:" + label))));
    keyCache.set(label, k!);
  }
  return k!;
}

/** Deterministic secp256k1 wallet (the "classical half" of an account) from a label. */
export function ecWallet(label: string) {
  return new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes("oraqle-test-ec:" + label)), ethers.provider);
}

export const mlSign = (k: PqKey, msg: string | Uint8Array) => ethers.hexlify(mldsa87.sign(k.secretKey, ethers.getBytes(msg)));

// --------------------------------------------------------------- precompiles

export async function installPrecompiles() {
  for (const [name, addr] of [
    ["MockPqcVerify", PQC_VERIFY],
    ["MockPqcKeyStatus", PQC_KEY_STATUS],
  ] as const) {
    const f = await ethers.getContractFactory(name);
    const c = await f.deploy();
    await c.waitForDeployment();
    const code = await ethers.provider.getCode(await c.getAddress());
    await network.provider.send("hardhat_setCode", [addr, code]);
  }
  const verifier = (await ethers.getContractAt("MockPqcVerify", PQC_VERIFY)) as unknown as MockPqcVerify;
  const registry = (await ethers.getContractAt("MockPqcKeyStatus", PQC_KEY_STATUS)) as unknown as MockPqcKeyStatus;
  return { verifier, registry };
}

export async function setCode(addr: string, code: string) {
  await network.provider.send("hardhat_setCode", [addr, code]);
}

export async function registry() {
  return (await ethers.getContractAt("MockPqcKeyStatus", PQC_KEY_STATUS)) as unknown as MockPqcKeyStatus;
}
export async function verifier() {
  return (await ethers.getContractAt("MockPqcVerify", PQC_VERIFY)) as unknown as MockPqcVerify;
}

const tupleId = (pk: string, sig: string, msg: string) =>
  ethers.solidityPackedKeccak256(["bytes32", "bytes32", "bytes32"], [ethers.keccak256(pk), ethers.keccak256(sig), ethers.keccak256(msg)]);

/** Real ML-DSA-87 verification; approves the tuple in the mock iff it verifies. */
export async function approveIfValid(pubkey: string, sig: string, msg: string): Promise<boolean> {
  const sigBytes = ethers.getBytes(sig);
  const pkBytes = ethers.getBytes(pubkey);
  if (sigBytes.length !== 4627 || pkBytes.length !== 2592) return false;
  let ok = false;
  try {
    ok = mldsa87.verify(pkBytes, ethers.getBytes(msg), sigBytes);
  } catch {
    ok = false;
  }
  if (ok) {
    const v = await verifier();
    const id = tupleId(pubkey, sig, msg);
    if (!(await v.approved(id))) await (await v.approve(id)).wait();
  }
  return ok;
}

// --------------------------------------------------------------- observations

export interface Obs {
  reporterIndex: number;
  price: bigint;
  observedAt: bigint;
  signature: string;
}

/** Reporter `index` signs, with ML-DSA-87 key `key`, the contract-produced observation message. */
export async function signObs(
  agg: OraqleAggregator,
  key: PqKey,
  reporterIndex: number,
  feedId: string,
  roundId: BigNumberish,
  price: bigint,
  observedAt: bigint,
): Promise<Obs> {
  const msg = await agg.observationMessage(feedId, roundId, price, observedAt);
  return { reporterIndex, price, observedAt, signature: mlSign(key, msg) };
}

/** Approve, in the verify mock, exactly the observations that really verify for this call. */
export async function syncVerifier(agg: OraqleAggregator, feedId: string, roundId: BigNumberish, obs: Obs[]) {
  const reg = await registry();
  const n = await agg.reporterCount();
  for (const o of obs) {
    if (BigInt(o.reporterIndex) >= n) continue;
    const reporter = await agg.reporters(o.reporterIndex);
    const [registered, , pubkey] = await reg.pqcKeyStatus(reporter);
    if (!registered) continue;
    const msg = await agg.observationMessage(feedId, roundId, o.price, o.observedAt);
    await approveIfValid(pubkey, o.signature, msg);
  }
}

export async function transmit(agg: OraqleAggregator, feedId: string, roundId: BigNumberish, obs: Obs[], from?: Signer) {
  await syncVerifier(agg, feedId, roundId, obs);
  return (from ? agg.connect(from) : agg).transmit(feedId, roundId, obs);
}

export async function now(): Promise<bigint> {
  const b = await ethers.provider.getBlock("latest");
  return BigInt(b!.timestamp);
}

// --------------------------------------------------------------- governance

export interface CouncilSig {
  memberIndex: number;
  signature: string;
}

export async function signGov(
  agg: OraqleAggregator,
  members: { index: number; key: PqKey }[],
  actionType: number,
  params: string,
  nonce?: bigint,
): Promise<CouncilSig[]> {
  const n = nonce ?? (await agg.govNonce());
  const msg = await agg.governanceMessage(n, actionType, params);
  return members.map((m) => ({ memberIndex: m.index, signature: mlSign(m.key, msg) }));
}

export async function syncGovernance(agg: OraqleAggregator, actionType: number, params: string, sigs: CouncilSig[]) {
  const reg = await registry();
  const council = await agg.getCouncil();
  const msg = await agg.governanceMessage(await agg.govNonce(), actionType, params);
  for (const s of sigs) {
    if (s.memberIndex >= council.length) continue;
    const [registered, , pubkey] = await reg.pqcKeyStatus(council[s.memberIndex]);
    if (registered) await approveIfValid(pubkey, s.signature, msg);
  }
}

export async function executeGov(agg: OraqleAggregator, actionType: number, params: string, sigs: CouncilSig[]) {
  await syncGovernance(agg, actionType, params, sigs);
  return agg.executeGovernance(actionType, params, sigs);
}

export const coder = ethers.AbiCoder.defaultAbiCoder();
export const enc = {
  address: (a: string) => coder.encode(["address"], [a]),
  thresholds: (t: number, st: number) => coder.encode(["uint8", "uint8"], [t, st]),
  feed: (feedId: string, c: typeof FEED_CFG) =>
    coder.encode(["bytes32", "tuple(bool,uint32,uint32,uint16)"], [feedId, [c.enabled, c.maxObservationAge, c.heartbeat, c.maxJumpBps]]),
  pause: (p: boolean) => coder.encode(["bool"], [p]),
  council: (members: string[], t: number) => coder.encode(["address[]", "uint8"], [members, t]),
};

// --------------------------------------------------------------- classic twin

/** Classic reporter signature: EIP-191 personal_sign over keccak256(observationMessage). */
export async function signClassicObs(
  agg: ClassicAggregator,
  wallet: { signMessage(m: Uint8Array): Promise<string> },
  reporterIndex: number,
  feedId: string,
  roundId: BigNumberish,
  price: bigint,
  observedAt: bigint,
): Promise<Obs> {
  const inner = ethers.keccak256(await agg.observationMessage(feedId, roundId, price, observedAt));
  const signature = await wallet.signMessage(ethers.getBytes(inner));
  return { reporterIndex, price, observedAt, signature };
}

// --------------------------------------------------------------- world fixture

export const N_REPORTERS = 5;
export const N_COUNCIL = 3;

/** Reporters R0..R4 and council C0..C2 with deterministic secp256k1 + ML-DSA-87 keys. */
export function actors() {
  const reporters = Array.from({ length: N_REPORTERS }, (_, i) => ({
    ec: ecWallet("reporter" + i),
    pq: pqKey("reporter" + i),
  }));
  const council = Array.from({ length: N_COUNCIL }, (_, i) => ({ ec: ecWallet("council" + i), pq: pqKey("council" + i) }));
  return { reporters, council };
}

export async function deployOraqle(reporterAddrs: AddressLike[], councilAddrs: AddressLike[], opts?: { threshold?: number; superThreshold?: number; councilThreshold?: number }) {
  return ethers.deployContract("OraqleAggregator", [
    reporterAddrs,
    opts?.threshold ?? 3,
    opts?.superThreshold ?? 4,
    councilAddrs,
    opts?.councilThreshold ?? 2,
    [ETH_USD, BTC_USD],
    [FEED_CFG, FEED_CFG],
  ]) as unknown as Promise<OraqleAggregator>;
}

/** Fresh chain state: mocks installed, keys registered (proven), Oraqle deployed. */
export async function oraqleFixture() {
  await installPrecompiles();
  const reg = await registry();
  const { reporters, council } = actors();
  for (const r of [...reporters, ...council]) {
    await reg.setKey(r.ec.address, r.pq.publicKey, true);
  }
  const agg = await deployOraqle(
    reporters.map((r) => r.ec.address),
    council.map((c) => c.ec.address),
  );
  await agg.waitForDeployment();
  return { agg, reporters, council, reg };
}

/** Build n observations from reporters [0..n) (or the given indexes) at `prices`. */
export async function makeObs(
  agg: OraqleAggregator,
  reporters: { pq: PqKey }[],
  feedId: string,
  roundId: BigNumberish,
  prices: bigint[],
  indexes?: number[],
  observedAt?: bigint,
): Promise<Obs[]> {
  const t = observedAt ?? (await now());
  const idx = indexes ?? prices.map((_, i) => i);
  return Promise.all(idx.map((i, k) => signObs(agg, reporters[i].pq, i, feedId, roundId, prices[k], t)));
}

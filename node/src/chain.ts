/**
 * Native-lane (Cosmos) helpers: REST reads with explorer fallback, account sequence,
 * PQ key / window status, hybrid & classical tx signing, simulation, broadcast.
 */
import { StargateClient } from "@cosmjs/stargate";
import {
  EthNativeSigner, buildRegisterPqcKeyMsg, closeEvmWindowMsg, fetchEvmWindow, fetchPqcStatus, clearPqcStatusCache,
  openEvmWindowMsg, signProofOfPossession, isRegisteredPqcKey, qorechainRegistry,
  type EvmWindow, type PqcStatus, type UnifiedAccount, type FetchLike,
} from "@qorechain/sdk";
import type { EncodeObject } from "@cosmjs/proto-signing";
import { MsgSend } from "cosmjs-types/cosmos/bank/v1beta1/tx";
import { BinaryWriter } from "cosmjs-types/binary";
import { Coin } from "cosmjs-types/cosmos/base/v1beta1/coin";
import { COSMOS_CHAIN_ID, REST, REST_FALLBACK, REST_FALLBACK_COOKIE, RPC, nativeFee } from "./config.js";

const REST_TIMEOUT_MS = Number(process.env.ORAQLE_REST_TIMEOUT_MS ?? 8000);
let preferFallback = process.env.ORAQLE_REST_MODE === "fallback";
/** Force REST GETs through the explorer proxy (true) or back to the primary (false). */
export function setRestFallback(on: boolean) { preferFallback = on; }

function withTimeout(init: RequestInit = {}): RequestInit {
  return { ...init, signal: init.signal ?? AbortSignal.timeout(REST_TIMEOUT_MS) };
}

/**
 * GET-only fetch for the SDK's REST helpers. Tries ORAQLE_REST; on a transport error or 5xx
 * retries the same path through the explorer's LCD proxy (Cookie qore-network=testnet).
 * Once the primary has failed, later reads go straight to the fallback.
 */
export const restFetch: FetchLike = async (input, init) => {
  const url = String(input);
  const isGet = !init?.method || init.method.toUpperCase() === "GET";
  const path = url.startsWith(REST) ? url.slice(REST.length) : undefined;
  const viaFallback = () =>
    fetch(REST_FALLBACK + path, withTimeout({ ...init, headers: { ...(init?.headers as Record<string, string>), Cookie: REST_FALLBACK_COOKIE } }));
  if (isGet && path !== undefined && preferFallback) return viaFallback();
  try {
    const r = await fetch(url, withTimeout(init));
    if (r.status >= 500 && isGet && path !== undefined) return viaFallback();
    return r;
  } catch (e) {
    if (!isGet || path === undefined) throw e;
    preferFallback = true;
    return viaFallback();
  }
};

export async function restGet<T = any>(path: string): Promise<{ status: number; body: T | null }> {
  const r = await restFetch(`${REST}${path}`);
  let body: T | null = null;
  try { body = (await r.json()) as T; } catch { /* empty */ }
  return { status: r.status, body };
}

export interface AccountSeq { exists: boolean; accountNumber: bigint; sequence: bigint }

export async function accountSeq(address: string): Promise<AccountSeq> {
  const { status, body } = await restGet<any>(`/cosmos/auth/v1beta1/accounts/${address}`);
  if (status === 404 || (body && body.code === 5)) return { exists: false, accountNumber: 0n, sequence: 0n };
  if (status !== 200 || !body?.account) throw new Error(`account query ${address}: HTTP ${status} ${JSON.stringify(body)?.slice(0, 200)}`);
  const a = body.account.base_account ?? body.account;
  return { exists: true, accountNumber: BigInt(a.account_number ?? 0), sequence: BigInt(a.sequence ?? 0) };
}

export async function balanceUqor(address: string): Promise<bigint> {
  const { body } = await restGet<any>(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=uqor`);
  return BigInt(body?.balance?.amount ?? 0);
}

export async function pqcStatus(address: string, fresh = true): Promise<PqcStatus> {
  if (fresh) clearPqcStatusCache();
  return fetchPqcStatus({ rest: REST, address, fetch: restFetch });
}

/** Registered AND it is this account's derived key AND possession proven (what the aggregator demands). */
export async function pqcReady(acc: UnifiedAccount): Promise<{ registered: boolean; mine?: boolean; proven?: boolean; algorithmId?: number }> {
  const s = await pqcStatus(acc.cosmos);
  if (!s.registered) return { registered: false };
  return { registered: true, mine: isRegisteredPqcKey(s, acc.pqc.publicKey), proven: s.possessionProven, algorithmId: s.algorithmId };
}

export async function windowStatus(address: string): Promise<EvmWindow> {
  return fetchEvmWindow({ rest: REST, address, fetch: restFetch });
}

export async function latestHeight(): Promise<bigint> {
  const { body } = await restGet<any>(`/cosmos/base/tendermint/v1beta1/blocks/latest`);
  return BigInt(body?.block?.header?.height ?? 0);
}

// ---- message builders -----------------------------------------------------------------------

export function registerPqcMsg(acc: UnifiedAccount): EncodeObject {
  const proofOfPossession = signProofOfPossession({ chainId: COSMOS_CHAIN_ID, account: acc.cosmos, keypair: acc.pqc });
  return buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession });
}

export function bankSendMsg(from: string, to: string, uqor: bigint): EncodeObject {
  return {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    value: MsgSend.fromPartial({ fromAddress: from, toAddress: to, amount: [{ denom: "uqor", amount: uqor.toString() }] }),
  };
}

export interface WindowSpec { blocks: bigint; maxTxs: bigint; maxValue: bigint; allowedTargets?: string[]; validators?: string[] }

export function windowMsg(acc: UnifiedAccount, w: WindowSpec): EncodeObject {
  return openEvmWindowMsg({
    sender: acc.cosmos, blocks: w.blocks, maxTxs: w.maxTxs, maxValue: w.maxValue,
    ...(w.allowedTargets?.length ? { allowedTargets: w.allowedTargets } : {}),
    ...(w.validators?.length ? { validators: w.validators } : {}),
  });
}

export { closeEvmWindowMsg };

// ---- ERC-20 module (cosmos/evm erc20 v1): bank coin <-> ERC-20 conversion ----------------------
// The SDK registry has no erc20 types, so MsgConvertCoin is encoded here by hand:
//   message MsgConvertCoin { cosmos.base.v1beta1.Coin coin = 1; string receiver = 2; string sender = 3; }
export const CONVERT_COIN_TYPE_URL = "/cosmos.evm.erc20.v1.MsgConvertCoin";
interface ConvertCoin { coin: { denom: string; amount: string }; receiver: string; sender: string }
const MsgConvertCoinType = {
  encode(m: ConvertCoin, w: BinaryWriter = BinaryWriter.create()) {
    Coin.encode(Coin.fromPartial(m.coin), w.uint32(10).fork()).ldelim();
    if (m.receiver) w.uint32(18).string(m.receiver);
    if (m.sender) w.uint32(26).string(m.sender);
    return w;
  },
  decode(): ConvertCoin { throw new Error("MsgConvertCoin decode not supported"); },
  fromPartial: (m: ConvertCoin) => m,
};
const registry = qorechainRegistry();
registry.register(CONVERT_COIN_TYPE_URL, MsgConvertCoinType as any);

/** Bank coin `erc20:<EIP-55 addr>` (held by `sender`, a qor1 address) -> ERC-20 balance of `receiver` (0x). */
export function convertCoinMsg(sender: string, receiver: string, denom: string, amount: bigint): EncodeObject {
  return { typeUrl: CONVERT_COIN_TYPE_URL, value: { coin: { denom, amount: amount.toString() }, receiver, sender } };
}

export async function bankBalance(address: string, denom: string): Promise<bigint> {
  const r = await restGet<{ balance?: { amount: string } }>(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`);
  return BigInt(r.body?.balance?.amount ?? "0");
}

// ---- sign / simulate / broadcast ---------------------------------------------------------------

export interface SignedTx { txBytes: Uint8Array; accountNumber: bigint; sequence: bigint; mode: "hybrid" | "classical"; signBytesVersion?: string }

export async function signTx(
  acc: UnifiedAccount,
  mode: "hybrid" | "classical",
  messages: EncodeObject[],
  opts: { fee?: ReturnType<typeof nativeFee>; memo?: string; seq?: AccountSeq } = {},
): Promise<SignedTx> {
  const seq = opts.seq ?? (await accountSeq(acc.cosmos));
  const signer = new EthNativeSigner(acc, { signMode: mode, rest: REST, fetch: restFetch, registry });
  const signBytesVersion = mode === "hybrid" ? await signer.resolveSignBytesVersion(COSMOS_CHAIN_ID) : undefined;
  const { txRawBytes } = signer.sign({
    chainId: COSMOS_CHAIN_ID,
    accountNumber: seq.accountNumber,
    sequence: seq.sequence,
    fee: opts.fee ?? nativeFee(),
    memo: opts.memo ?? "oraqle",
    messages,
    signBytesVersion,
  });
  return { txBytes: txRawBytes, accountNumber: seq.accountNumber, sequence: seq.sequence, mode, signBytesVersion };
}

/** POST /cosmos/tx/v1beta1/simulate (primary REST only: the explorer proxy is read-only). */
export async function simulate(txBytes: Uint8Array): Promise<{ ok: boolean; gasUsed?: bigint; error?: string }> {
  try { return await simulateRaw(txBytes); } catch (e) {
    return { ok: false, error: `simulate unreachable (${REST}): ${(e as Error).message}` };
  }
}
async function simulateRaw(txBytes: Uint8Array): Promise<{ ok: boolean; gasUsed?: bigint; error?: string }> {
  const r = await fetch(`${REST}/cosmos/tx/v1beta1/simulate`, withTimeout({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tx_bytes: Buffer.from(txBytes).toString("base64") }),
  }));
  const j = (await r.json().catch(() => ({}))) as any;
  if (r.ok && j.gas_info) return { ok: true, gasUsed: BigInt(j.gas_info.gas_used) };
  return { ok: false, error: j.message ?? `HTTP ${r.status}` };
}

export interface BroadcastResult { hash: string; code: number; rawLog?: string; height?: number; gasUsed?: bigint }

/** Broadcast via Tendermint RPC (default) or REST (ORAQLE_BROADCAST=rest); waits for inclusion. */
export async function broadcast(txBytes: Uint8Array): Promise<BroadcastResult> {
  if (process.env.ORAQLE_BROADCAST === "rest") {
    const r = await fetch(`${REST}/cosmos/tx/v1beta1/txs`, withTimeout({
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_bytes: Buffer.from(txBytes).toString("base64"), mode: "BROADCAST_MODE_SYNC" }),
    }));
    const j = (await r.json()) as any;
    const tr = j.tx_response ?? {};
    if (tr.code) return { hash: tr.txhash, code: tr.code, rawLog: tr.raw_log };
    return waitForTx(tr.txhash);
  }
  const client = await StargateClient.connect(RPC);
  try {
    const res = await client.broadcastTx(txBytes, 60_000, 2_000);
    return { hash: res.transactionHash, code: res.code, rawLog: (res as { rawLog?: string }).rawLog, height: res.height, gasUsed: res.gasUsed };
  } finally {
    client.disconnect();
  }
}

export async function waitForTx(hash: string, tries = 30): Promise<BroadcastResult> {
  for (let i = 0; i < tries; i++) {
    const { status, body } = await restGet<any>(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (status === 200 && body?.tx_response) {
      const t = body.tx_response;
      return { hash, code: t.code, rawLog: t.raw_log, height: Number(t.height), gasUsed: BigInt(t.gas_used ?? 0) };
    }
    await sleep(2000);
  }
  throw new Error(`tx ${hash} not found after ${tries * 2}s`);
}

/** After a native tx, wait until the account sequence (== EVM nonce) has moved past `after`. */
export async function waitForSequence(address: string, after: bigint, timeoutMs = 60_000): Promise<bigint> {
  const t0 = Date.now();
  for (;;) {
    const s = await accountSeq(address);
    if (s.sequence > after) return s.sequence;
    if (Date.now() - t0 > timeoutMs) throw new Error(`sequence of ${address} did not advance past ${after}`);
    await sleep(1500);
  }
}

/** Sign (+ optional simulate) and, unless dryRun, broadcast. Prints a compact summary. */
export async function sendNative(
  acc: UnifiedAccount,
  mode: "hybrid" | "classical",
  messages: EncodeObject[],
  opts: { dryRun?: boolean; label?: string; fee?: ReturnType<typeof nativeFee>; log?: (s: string) => void } = {},
): Promise<{ signed: SignedTx; result?: BroadcastResult; sim?: Awaited<ReturnType<typeof simulate>> }> {
  const log = opts.log ?? console.log;
  const seq = await accountSeq(acc.cosmos);
  const signed = await signTx(acc, mode, messages, { fee: opts.fee, seq });
  const label = opts.label ?? messages.map((m) => m.typeUrl.split(".").pop()).join("+");
  log(`  ${label}: ${mode} tx ${signed.txBytes.length} B (acct#${seq.accountNumber} seq ${seq.sequence}${signed.signBytesVersion ? `, sign-bytes ${signed.signBytesVersion}` : ""})`);
  if (opts.dryRun) {
    const sim: Awaited<ReturnType<typeof simulate>> = seq.exists ? await simulate(signed.txBytes).catch((e) => ({ ok: false, error: String(e) })) : { ok: false, error: "account not on chain yet (unfunded)" };
    log(`    dry-run: not broadcast. simulate: ${sim.ok ? `ok, gas ${sim.gasUsed}` : sim.error}`);
    if (process.env.ORAQLE_PRINT_TX) log(`    tx_bytes(base64): ${Buffer.from(signed.txBytes).toString("base64")}`);
    return { signed, sim };
  }
  if (!seq.exists) throw new Error(`${acc.cosmos} does not exist on chain: fund it first`);
  const result = await broadcast(signed.txBytes);
  log(`    ${result.code === 0 ? "OK" : `FAILED code ${result.code}: ${result.rawLog}`}  ${result.hash}`);
  if (result.code !== 0) throw new Error(`${label} failed: code ${result.code} ${result.rawLog ?? ""}`);
  return { signed, result };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

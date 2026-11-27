/**
 * EVM lane helpers (viem). QoreChain specifics:
 *  - every EVM tx needs a live PQ-opened window; a refusal surfaces over JSON-RPC as
 *    "Missing or invalid parameters" (-32602) or "no open EVM authorisation window"/"exhausted".
 *  - the window charges gasLimit x maxFeePerGas against max_value, so keep both tight:
 *    gas = estimate x 1.3 (eth_estimateGas is free / not counted), fee cap = 1.5 x baseFee + tip.
 */
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, http,
  type Abi, type Address, type Hex, type PublicClient,
} from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { classifyEvmWindowRejection } from "@qorechain/sdk";
import { EVM_RPC, MAX_FEE_CAP_WEI, diana } from "./config.js";

export const publicClient: PublicClient = createPublicClient({ chain: diana, transport: http(EVM_RPC, { timeout: 20_000 }) }) as PublicClient;
export const walletFor = (account: PrivateKeyAccount) =>
  createWalletClient({ account, chain: diana, transport: http(EVM_RPC, { timeout: 30_000 }) });

export interface FeePlan { type: "eip1559" | "legacy"; maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint; gasPrice?: bigint; baseFee?: bigint; ethGasPrice: bigint }

/** Fee plan from the live chain. ORAQLE_TX_TYPE=legacy forces type-0 txs at eth_gasPrice. */
export async function feePlan(): Promise<FeePlan> {
  const [gp, block] = await Promise.all([publicClient.getGasPrice(), publicClient.getBlock({ blockTag: "latest" })]);
  if (process.env.ORAQLE_TX_TYPE === "legacy" || block.baseFeePerGas == null) return { type: "legacy", gasPrice: gp, ethGasPrice: gp };
  const base = block.baseFeePerGas;
  const tip = gp > base ? gp - base : 1_000_000_000n;
  let maxFee = (base * 3n) / 2n + tip;
  if (maxFee > MAX_FEE_CAP_WEI) maxFee = MAX_FEE_CAP_WEI;
  return { type: "eip1559", maxFeePerGas: maxFee, maxPriorityFeePerGas: tip, baseFee: base, ethGasPrice: gp };
}

export const feeFields = (f: FeePlan) =>
  f.type === "legacy"
    ? { type: "legacy" as const, gasPrice: f.gasPrice! }
    : { type: "eip1559" as const, maxFeePerGas: f.maxFeePerGas!, maxPriorityFeePerGas: f.maxPriorityFeePerGas! };

/** wei a tx may consume as the window counts it: gas x fee cap (+ value). */
export const maxCostWei = (gas: bigint, f: FeePlan, value = 0n) => value + gas * (f.maxFeePerGas ?? f.gasPrice ?? 0n);

export type WindowRefusal = "no-pqc-key" | "no-window" | "exhausted" | "invalid" | undefined;

export function windowRefusal(e: unknown): WindowRefusal {
  try {
    const c = classifyEvmWindowRejection(e as never) as WindowRefusal | null;
    if (c) return c;
  } catch { /* ignore */ }
  const m = errText(e);
  if (/Missing or invalid parameters/i.test(m)) return "no-window";
  if (/no open EVM authori[sz]ation window/i.test(m)) return "no-window";
  if (/window exhausted/i.test(m)) return "exhausted";
  return undefined;
}

export function errText(e: unknown): string {
  if (e instanceof BaseError) return [e.shortMessage, e.details, e.message].filter(Boolean).join(" | ");
  return e instanceof Error ? e.message : String(e);
}

/** Decoded revert reason (custom error name + args) if any. */
export function revertReason(e: unknown): string | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (r instanceof ContractFunctionRevertedError) {
      const n = r.data?.errorName;
      if (n) return `${n}(${(r.data?.args ?? []).map(String).join(",")})`;
      return r.reason ?? r.shortMessage;
    }
  }
  return undefined;
}

export interface SendResult { ok: boolean; hash?: Hex; status?: "success" | "reverted"; gasUsed?: bigint; error?: string; reason?: string; refusal?: WindowRefusal }

/**
 * Simulate (eth_call), estimate gas, then send a contract write and wait for the receipt.
 * Simulation revert => no tx is sent (returns reason). `dryRun` stops after simulate+estimate.
 */
export async function sendContract(p: {
  account: PrivateKeyAccount; address: Address; abi: Abi; functionName: string; args: readonly unknown[];
  dryRun?: boolean; gas?: bigint; fees?: FeePlan; skipSimulate?: boolean;
}): Promise<SendResult> {
  const { account, address, abi, functionName, args } = p;
  if (!p.skipSimulate) {
    try {
      await publicClient.simulateContract({ account, address, abi, functionName, args } as never);
    } catch (e) {
      return { ok: false, error: errText(e).split("\n")[0], reason: revertReason(e) ?? errText(e).split("\n")[0], refusal: windowRefusal(e) };
    }
  }
  let gas = p.gas;
  if (!gas) {
    try {
      const est = await publicClient.estimateContractGas({ account, address, abi, functionName, args } as never);
      gas = (est * 13n) / 10n;
    } catch {
      gas = 3_000_000n;
    }
  }
  if (gas > 30_000_000n) gas = 30_000_000n;
  const fees = p.fees ?? (await feePlan());
  if (p.dryRun) return { ok: true, error: `dry-run: gas ${gas}, max cost ${maxCostWei(gas, fees)} wei` };
  try {
    const nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: "pending" });
    const hash = await walletFor(account).writeContract({ address, abi, functionName, args, gas, nonce, ...feeFields(fees) } as never);
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 90_000 });
    let reason: string | undefined;
    if (r.status === "reverted") {
      // Recover the custom error by replaying the call against the parent block's state.
      try {
        await publicClient.simulateContract({ account, address, abi, functionName, args, blockNumber: r.blockNumber - 1n } as never);
        reason = "reverted (replay did not reproduce)";
      } catch (e) { reason = revertReason(e) ?? errText(e).split("\n")[0]; }
    }
    return { ok: r.status === "success", hash, status: r.status, gasUsed: r.gasUsed, reason };
  } catch (e) {
    return { ok: false, error: errText(e).split("\n")[0], reason: revertReason(e), refusal: windowRefusal(e) };
  }
}

export async function pqcKeyStatusEvm(address: Address) {
  const { PQC_ABI, PQC_KEY_STATUS_ADDR } = await import("./abi.js");
  const [registered, algorithmId, pubkey, possessionProven] = (await publicClient.readContract({
    address: PQC_KEY_STATUS_ADDR, abi: PQC_ABI, functionName: "pqcKeyStatus", args: [address],
  })) as readonly [boolean, number, Hex, boolean];
  return { registered, algorithmId, pubkey, possessionProven };
}

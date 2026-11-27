/**
 * EVM authorisation window management (recipe: QoreChain Build Before Q-Day workshop 2, scripts/window.ts).
 * A window is opened by a hybrid-signed (secp256k1 + ML-DSA-87) MsgOpenEVMWindow; opening
 * advances the account sequence (== EVM nonce), so we wait for it before sending EVM txs.
 */
import { evmWindowCost } from "@qorechain/evm";
import type { EvmWindow, UnifiedAccount } from "@qorechain/sdk";
import { sendNative, waitForSequence, windowMsg, windowStatus, accountSeq, type WindowSpec } from "./chain.js";

export interface EnsureWindowOpts {
  /** Exact allowed_targets (empty/undefined = unscoped). */
  targets?: string[];
  /** ERC-1271/ecrecover "validators" list (v3.2.8). */
  validators?: string[];
  blocks?: bigint;
  maxTxs?: bigint;
  maxValue?: bigint;
  /** Re-open when fewer remain. */
  minTxs?: bigint;
  minBlocks?: bigint;
  minValueUqor?: bigint;
  dryRun?: boolean;
  log?: (s: string) => void;
}

const sameSet = (a: string[] = [], b: string[] = []) => {
  const A = new Set(a.map((x) => x.toLowerCase())); const B = new Set(b.map((x) => x.toLowerCase()));
  return A.size === B.size && [...A].every((x) => B.has(x));
};

export function windowOk(w: EvmWindow, o: EnsureWindowOpts): { ok: boolean; why?: string } {
  if (!w.found) return { ok: false, why: "no window" };
  if (!w.live) return { ok: false, why: "window not live (expired/exhausted)" };
  if (w.remainingTxs < (o.minTxs ?? 2n)) return { ok: false, why: `only ${w.remainingTxs} txs left` };
  if (w.remainingBlocks < (o.minBlocks ?? 100n)) return { ok: false, why: `only ${w.remainingBlocks} blocks left` };
  if (w.remainingValue < (o.minValueUqor ?? 0n)) return { ok: false, why: `only ${w.remainingValue} uqor left` };
  if (!sameSet(w.allowedTargets, o.targets)) return { ok: false, why: `scope [${w.allowedTargets.join(",")}] != wanted [${(o.targets ?? []).join(",")}]` };
  return { ok: true };
}

/** Per-tx window charge in uqor for a tx of `gas` at `maxFeePerGas` wei. */
export const perTxUqor = (gas: bigint, maxFeePerGas: bigint) => evmWindowCost({ gas, maxFeePerGas });

export function defaultSpec(o: EnsureWindowOpts): WindowSpec {
  const maxTxs = o.maxTxs ?? BigInt(process.env.ORAQLE_WINDOW_TXS ?? "300");
  const perTx = perTxUqor(BigInt(process.env.ORAQLE_WINDOW_GAS_PER_TX ?? "3000000"), BigInt(process.env.ORAQLE_MAX_FEE_WEI ?? "250000000000"));
  return {
    blocks: o.blocks ?? BigInt(process.env.ORAQLE_WINDOW_BLOCKS ?? "17280"),
    maxTxs,
    maxValue: o.maxValue ?? BigInt(process.env.ORAQLE_WINDOW_MAX_UQOR ?? (perTx * maxTxs).toString()),
    allowedTargets: o.targets,
    validators: o.validators,
  };
}

/** Make sure `acc` has a live window matching `o`; opens one (hybrid) if not. Returns the window. */
export async function ensureWindow(acc: UnifiedAccount, o: EnsureWindowOpts = {}): Promise<{ opened: boolean; window: EvmWindow; hash?: string }> {
  const log = o.log ?? console.log;
  if (process.env.ORAQLE_NO_WINDOW === "1") {
    // Local chains (hardhat/anvil) have no window module.
    return { opened: false, window: { found: false, live: true, openedHeight: 0n, expiryHeight: 0n, maxTxs: 0n, usedTxs: 0n, maxValue: 0n, usedValue: 0n, remainingBlocks: 0n, remainingTxs: 0n, remainingValue: 0n, nativeOnly: false, allowedTargets: [] } };
  }
  const w = await windowStatus(acc.cosmos);
  const chk = windowOk(w, o);
  if (chk.ok) return { opened: false, window: w };
  const spec = defaultSpec(o);
  log(`  window for ${acc.cosmos}: ${chk.why} -> opening ${spec.blocks} blocks, ${spec.maxTxs} txs, ${spec.maxValue} uqor, targets [${(spec.allowedTargets ?? []).join(",") || "any"}]`);
  const before = await accountSeq(acc.cosmos);
  const res = await sendNative(acc, "hybrid", [windowMsg(acc, spec)], { dryRun: o.dryRun, label: "MsgOpenEVMWindow", log });
  if (o.dryRun) return { opened: false, window: w };
  // Opening advances the nonce: wait until the sequence moved before signing EVM txs.
  await waitForSequence(acc.cosmos, before.sequence);
  const after = await windowStatus(acc.cosmos);
  return { opened: true, window: after, hash: res.result?.hash };
}

export function fmtWindow(w: EvmWindow): string {
  if (!w.found) return "none";
  return `${w.live ? "LIVE" : "dead"} ${w.remainingBlocks}blk ${w.remainingTxs}tx ${w.remainingValue}uqor${w.nativeOnly ? " native-only" : ""}${w.allowedTargets.length ? ` targets=[${w.allowedTargets.map((t) => t.slice(0, 8)).join(",")}]` : " unscoped"}`;
}

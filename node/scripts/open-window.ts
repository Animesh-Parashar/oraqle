/**
 * open-window: open / inspect / close an EVM authorisation window (hybrid-signed MsgOpenEVMWindow).
 *
 *   npm run window -- --role transmitter                       scoped to [Oraqle, Classic] (default for transmitter)
 *   npm run window -- --role deployer --targets none           unscoped (deploys need it)
 *   npm run window -- --role attacker --targets classic,classicVault,qusd,classicQusd,collateral,oracle,vault
 *   npm run window -- --reporters-consent                      R0..R4: windows listing ClassicAggregator, so the
 *                                                              chain lets ecrecover() return their address (v3.2.8)
 *   npm run window -- --role alice --status | --close
 *   flags: --blocks N --txs N --max-uqor N --dry-run --force (re-open even if live)
 *
 * --targets accepts 0x addresses or deployment names: oracle, classic, vault, classicVault, qusd,
 * classicQusd, collateral (fETH), nativeMirror, crossvm (0x…0901).
 */
import type { RoleName } from "../src/accounts.js";
import { role } from "../src/accounts.js";
import { closeEvmWindowMsg, sendNative, windowStatus } from "../src/chain.js";
import { loadDeployments } from "../src/config.js";
import { ensureWindow, fmtWindow } from "../src/window.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const DRY = flag("dry-run");

const FETH = "0x02292293c13880a26242690eb70a0e42B8E91c28";
function resolveTargets(spec: string | undefined, fallback: string[]): string[] {
  if (spec === undefined) return fallback;
  if (spec === "none" || spec === "") return [];
  const d = loadDeployments() as Record<string, unknown>;
  const names: Record<string, unknown> = {
    oracle: d.OraqleAggregator, classic: d.ClassicAggregator, vault: d.QVault, classicvault: d.QVaultClassic,
    qusd: d.qusd, classicqusd: d.classicQusd, collateral: d.collateral ?? FETH, feth: FETH, nativemirror: d.nativeMirror,
    crossvm: "0x0000000000000000000000000000000000000901",
  };
  return spec.split(",").map((s) => {
    const t = s.trim();
    if (/^0x[0-9a-fA-F]{40}$/.test(t)) return t;
    const a = names[t.toLowerCase()];
    if (typeof a !== "string") throw new Error(`target "${t}" unknown (not deployed?)`);
    return a;
  });
}

async function one(name: RoleName, targets: string[], extra: { blocks?: bigint; maxTxs?: bigint; maxValue?: bigint }) {
  const r = await role(name);
  const w = await windowStatus(r.acc.cosmos);
  console.log(`${name} ${r.acc.cosmos} (${r.acc.evm})\n  current: ${fmtWindow(w)}`);
  if (flag("status")) return;
  if (flag("close")) {
    await sendNative(r.acc, "hybrid", [closeEvmWindowMsg(r.acc.cosmos)], { dryRun: DRY, label: "MsgCloseEVMWindow" });
    return;
  }
  const res = await ensureWindow(r.acc, { targets, ...extra, minTxs: flag("force") ? 1n << 60n : 2n, dryRun: DRY });
  console.log(res.opened ? `  opened: ${fmtWindow(res.window)}  tx ${res.hash}` : DRY ? "  (dry run)" : "  already live and matching — nothing to do (--force to re-open)");
  if (res.opened) console.log("  note: opening advanced the account nonce; sign EVM txs only now.");
}

async function main() {
  const extra = {
    blocks: opt("blocks") ? BigInt(opt("blocks")!) : undefined,
    maxTxs: opt("txs") ? BigInt(opt("txs")!) : undefined,
    maxValue: opt("max-uqor") ? BigInt(opt("max-uqor")!) : undefined,
  };
  if (flag("reporters-consent")) {
    const classic = resolveTargets("classic", []);
    // Reporters never send EVM txs: 1 tx / 1 uqor bounds make the window useless for spending,
    // it only consents to ClassicAggregator checking their secp256k1 signatures.
    for (const i of [0, 1, 2, 3, 4]) await one(`R${i}` as RoleName, classic, { blocks: extra.blocks, maxTxs: 1n, maxValue: 1n });
    return;
  }
  const name = (opt("role") ?? "transmitter") as RoleName;
  const spec = opt("targets") ?? (name === "transmitter" ? "oracle,classic" : undefined);
  await one(name, resolveTargets(spec, []), extra);
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; });

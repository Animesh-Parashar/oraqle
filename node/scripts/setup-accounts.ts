/**
 * setup-accounts: fund every role from the deployer (index 0) and register every role's
 * ML-DSA-87 key (with proof of possession). Idempotent: only tops up balances below target and
 * only registers keys that are missing.
 *
 *   npm run setup -- --plan                 funding plan: how much QOR the deployer needs in total
 *   npm run setup -- --dry-run              build + sign + simulate every tx, broadcast nothing
 *   npm run setup                           do it
 *   npm run setup -- --windows              also open the transmitter's scoped window
 *                                           (needs deployed aggregators)
 *   --transmitter-hours N  (default 8)      EVM gas budget for the transmitter
 *
 * Order: deployer registers its own key (classical, the one message allowed classically) ->
 * one hybrid multi-MsgSend from the deployer to all under-funded roles -> each role registers
 * its key (classical, paying its own fee).
 */
import type { EncodeObject } from "@cosmjs/proto-signing";
import { HEARTBEAT_S, loadDeployments, nativeFee } from "../src/config.js";
import { allRoles, role, type Role } from "../src/accounts.js";
import { accountSeq, balanceUqor, bankSendMsg, pqcReady, registerPqcMsg, sendNative, signTx, simulate, waitForSequence } from "../src/chain.js";
import { ensureWindow } from "../src/window.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const DRY = flag("dry-run");

const QOR = 1_000_000n;
const q = (x: number) => BigInt(Math.round(x * 1e6)); // QOR -> uqor
const fmt = (u: bigint) => `${(Number(u) / 1e6).toFixed(3)} QOR`;
const NATIVE_FEE = BigInt(nativeFee().amount[0].amount); // per hybrid/classical native tx

/** Gas assumptions for the EVM budget (live eth_gasPrice ~112.5 gwei; baseFee 100 gwei). */
const GAS_PRICE_WEI = 112_500_000_000n;
const evmQor = (gas: bigint) => (gas * GAS_PRICE_WEI) / 1_000_000_000_000n; // wei -> uqor
const TRANSMIT_ORAQLE_GAS = 1_400_000n; // 5 x (pqcKeyStatus + pqcVerify ~90k) + ~37 KB calldata
const TRANSMIT_CLASSIC_GAS = 250_000n;

interface PlanRow { role: string; index: number; target: bigint; why: string }

function plan(): PlanRow[] {
  const hours = Number(opt("transmitter-hours", "8"));
  const roundsPerHour = 3600 / HEARTBEAT_S; // per feed; deviations add more -> x1.5
  const evmPerHour = BigInt(Math.ceil(roundsPerHour * 2 * 1.5)) * (evmQor(TRANSMIT_ORAQLE_GAS) + evmQor(TRANSMIT_CLASSIC_GAS));
  const windowsPerDay = 5n; // 17,280-block windows last ~5 h on testnet
  const transmitter = NATIVE_FEE * (1n + windowsPerDay) + evmPerHour * BigInt(hours) + q(1); // +1 QOR ante headroom (gasLimit x feeCap)
  const reporter = NATIVE_FEE * (1n + windowsPerDay) + q(0.2); // register + ecrecover-consent windows for the classic twin
  const council = NATIVE_FEE + q(0.1);
  const attacker = NATIVE_FEE * 3n + q(6); // register + windows + ~15 attack txs (ante needs gas x feeCap)
  const user = NATIVE_FEE * 2n + q(1.5); // register + window + approve/deposit/mint
  return [
    { role: "transmitter", index: 1, target: transmitter, why: `register + ${windowsPerDay} windows + ${hours}h of transmits @${HEARTBEAT_S}s heartbeat x2 feeds x2 twins` },
    ...[0, 1, 2, 3, 4].map((i) => ({ role: `R${i}`, index: 2 + i, target: reporter, why: "register PQ key + classic-twin consent windows" })),
    ...[0, 1, 2].map((i) => ({ role: `C${i}`, index: 7 + i, target: council, why: "register PQ key" })),
    { role: "attacker", index: 10, target: attacker, why: "register + windows + Q-Day attack txs" },
    { role: "alice", index: 11, target: user, why: "register + window + vault txs (fETH separately)" },
    { role: "bob", index: 12, target: user, why: "register + window + vault txs (fETH separately)" },
  ];
}

/** What the deployer keeps for itself: own registration, funding tx, deploy window, ~20M gas of deploys. */
function deployerOwn(): bigint {
  return NATIVE_FEE * 4n + evmQor(25_000_000n) * 2n + q(1);
}

async function printPlan() {
  const rows = plan();
  const dep = await role("deployer");
  const own = deployerOwn();
  const sendFee = NATIVE_FEE * 2n; // the multi-send can be large: budget 2 fees
  const total = rows.reduce((a, r) => a + r.target, 0n) + own + sendFee;
  const margin = total / 10n;
  console.log(`Funding plan (gas price assumption ${Number(GAS_PRICE_WEI) / 1e9} gwei EVM, ${NATIVE_FEE} uqor per native tx)\n`);
  console.log(`${"role".padEnd(12)}${"idx".padEnd(5)}${"amount".padStart(14)}  why`);
  for (const r of rows) console.log(`${r.role.padEnd(12)}${String(r.index).padEnd(5)}${fmt(r.target).padStart(14)}  ${r.why}`);
  console.log(`${"deployer".padEnd(12)}${"0".padEnd(5)}${fmt(own).padStart(14)}  own key registration, unscoped deploy window, contract deploys`);
  console.log(`${"(fees)".padEnd(17)}${fmt(sendFee).padStart(14)}  multi-send tx`);
  console.log(`${"(margin 10%)".padEnd(17)}${fmt(margin).padStart(14)}`);
  const grand = total + margin;
  const grandRounded = ((grand + QOR - 1n) / QOR) * QOR;
  console.log(`\nTOTAL to send to the deployer: ${fmt(grandRounded)}  (${grandRounded} uqor)`);
  console.log(`deployer: ${dep.acc.cosmos}   (EVM ${dep.acc.evm})`);
  try {
    const have = await balanceUqor(dep.acc.cosmos);
    const already = (await Promise.all(rows.map(async (r) => { const b = await balanceUqor((await role(r.role as never)).acc.cosmos); return b < r.target ? b : r.target; }))).reduce((a, b) => a + b, 0n);
    const need = grandRounded - already - have;
    console.log(`deployer balance now: ${fmt(have)}; roles already hold ${fmt(already)} of their targets -> still needed: ${need > 0n ? fmt(need) : "nothing"}`);
  } catch (e) {
    console.log(`(could not read live balances: ${(e as Error).message})`);
  }
  console.log("\nNot covered: fETH for alice/bob/attacker (EVM token 0x0229…1c28; obtain from the testnet faucet/dashboard).");
}

async function registerIfNeeded(r: Role) {
  const st = await pqcReady(r.acc);
  if (st.registered) {
    console.log(`  ${r.role}: PQ key registered${st.mine === false ? " (BUT NOT the derived key!)" : ""}${st.proven === false ? " (possession NOT proven)" : ""}`);
    return;
  }
  const seq = await accountSeq(r.acc.cosmos);
  if (!seq.exists && !DRY) { console.log(`  ${r.role}: account not on chain (unfunded) — skipping registration`); return; }
  console.log(`  ${r.role}: registering ML-DSA-87 key (classical tx, with proof of possession)`);
  await sendNative(r.acc, "classical", [registerPqcMsg(r.acc)], { dryRun: DRY, label: `${r.role} MsgRegisterPQCKeyV2` });
  if (!DRY) await waitForSequence(r.acc.cosmos, seq.sequence); // included before the next tx signs
}

async function main() {
  if (flag("plan")) return printPlan();
  const dep = await role("deployer");
  const roles = (await allRoles()).filter((r) => r.index !== 0);
  console.log(`deployer ${dep.acc.cosmos} balance ${fmt(await balanceUqor(dep.acc.cosmos))}${DRY ? "  [DRY RUN: nothing is broadcast]" : ""}`);

  console.log("\n1) deployer key");
  await registerIfNeeded(dep);

  console.log("\n2) funding");
  const rows = plan();
  const msgs: EncodeObject[] = [];
  for (const r of rows) {
    const acc = roles.find((x) => x.role === r.role)!;
    const bal = await balanceUqor(acc.acc.cosmos);
    if (bal >= r.target) { console.log(`  ${r.role}: ${fmt(bal)} ok`); continue; }
    console.log(`  ${r.role}: ${fmt(bal)} -> send ${fmt(r.target - bal)}`);
    msgs.push(bankSendMsg(dep.acc.cosmos, acc.acc.cosmos, r.target - bal));
  }
  if (msgs.length) {
    // Size the fee from a simulation when the deployer exists; else a generous default.
    let fee = nativeFee(800_000n + 40_000n * BigInt(msgs.length));
    const seq = await accountSeq(dep.acc.cosmos);
    if (seq.exists) {
      const probe = await signTx(dep.acc, "hybrid", msgs, { seq, fee });
      const sim = await simulate(probe.txBytes);
      if (sim.ok && sim.gasUsed) fee = nativeFee((sim.gasUsed * 14n) / 10n);
      else console.log(`  (simulate: ${sim.error})`);
    }
    const before = seq.sequence;
    await sendNative(dep.acc, "hybrid", msgs, { dryRun: DRY, fee, label: `deployer MsgSend x${msgs.length}` });
    if (!DRY) await waitForSequence(dep.acc.cosmos, before);
  }

  console.log("\n3) role keys");
  for (const r of roles) await registerIfNeeded(r);

  if (flag("windows")) {
    console.log("\n4) transmitter scoped window");
    const d = loadDeployments();
    const targets = [d.OraqleAggregator, d.ClassicAggregator].filter(Boolean) as string[];
    if (!targets.length) console.log("  no aggregators deployed yet — skipped");
    else await ensureWindow(roles.find((r) => r.role === "transmitter")!.acc, { targets, dryRun: DRY });
  }
  console.log("\ndone. `npm run status` shows the result.");
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; });

/**
 * gov: PQ-council governance of OraqleAggregator. Council members (C0..C2) sign the exact
 * governance message with ML-DSA-87; anyone submits executeGovernance (default sender: deployer).
 *
 *   npm run gov -- pause true
 *   npm run gov -- pause false
 *   npm run gov -- set-thresholds 3 4
 *   npm run gov -- add-reporter 0x...
 *   npm run gov -- remove-reporter 0x...
 *   npm run gov -- set-feed ETH/USD true 300 600 1000        (enabled maxObservationAge heartbeat maxJumpBps)
 *   npm run gov -- set-council 0xA,0xB,0xC 2
 * flags: --signers 0,1 (council indexes; default all) --sender <role> --dry-run (simulate only)
 *        --offline --aggregator 0x.. --nonce N   (no chain: build + sign + verify, print JSON)
 */
import { getAddress, type Address, type Hex } from "viem";
import { councilMember, role, type RoleName } from "../src/accounts.js";
import { ORAQLE_ABI } from "../src/abi.js";
import { EVM_CHAIN_ID, EXPLORER_TX, feedId, loadDeployments, requireAddr } from "../src/config.js";
import { publicClient, sendContract, pqcKeyStatusEvm } from "../src/evm.js";
import { GovAction, actionHash, govMessage, govParams, mldsaSign, mldsaVerify, pubkeyHash } from "../src/message.js";
import { windowStatus } from "../src/chain.js";
import { ensureWindow, fmtWindow } from "../src/window.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const VALUE_OPTS = new Set(["--signers", "--sender", "--aggregator", "--nonce", "--chain-id"]);
const pos = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && VALUE_OPTS.has(argv[i - 1])));

function parseAction(): { type: GovAction; params: Hex; desc: string } {
  const [cmd, a, b, c, d, e] = pos;
  const bool = (s: string) => { if (s !== "true" && s !== "false") throw new Error(`expected true|false, got ${s}`); return s === "true"; };
  switch (cmd) {
    case "add-reporter": return { type: GovAction.ADD_REPORTER, params: govParams.addReporter(getAddress(a)), desc: `ADD_REPORTER ${a}` };
    case "remove-reporter": return { type: GovAction.REMOVE_REPORTER, params: govParams.removeReporter(getAddress(a)), desc: `REMOVE_REPORTER ${a}` };
    case "set-thresholds": return { type: GovAction.SET_THRESHOLDS, params: govParams.setThresholds(Number(a), Number(b)), desc: `SET_THRESHOLDS ${a}/${b}` };
    case "set-feed": return {
      type: GovAction.SET_FEED,
      params: govParams.setFeed(feedId(a), { enabled: bool(b), maxObservationAge: Number(c), heartbeat: Number(d), maxJumpBps: Number(e) }),
      desc: `SET_FEED ${a} enabled=${b} maxAge=${c} heartbeat=${d} maxJumpBps=${e}`,
    };
    case "pause": return { type: GovAction.PAUSE, params: govParams.pause(bool(a)), desc: `PAUSE ${a}` };
    case "set-council": return { type: GovAction.SET_COUNCIL, params: govParams.setCouncil(a.split(",").map((x) => getAddress(x.trim())), Number(b)), desc: `SET_COUNCIL [${a}] t=${b}` };
    default: throw new Error("action: add-reporter|remove-reporter|set-thresholds|set-feed|pause|set-council (see header)");
  }
}

async function main() {
  const act = parseAction();
  const offline = flag("offline");
  const aggregator = (offline ? opt("aggregator") ?? "0x1111111111111111111111111111111111111111" : requireAddr(loadDeployments(), "OraqleAggregator")) as Address;
  const chainId = offline ? Number(opt("chain-id") ?? EVM_CHAIN_ID) : await publicClient.getChainId();

  // Council: on-chain list (authoritative index order) or C0..C2 offline.
  const members = await Promise.all([0, 1, 2].map((i) => councilMember(i)));
  let onchainCouncil: Address[] = members.map((m) => m.acc.evm as Address);
  let nonce = BigInt(opt("nonce") ?? 0);
  if (!offline) {
    onchainCouncil = (await publicClient.readContract({ address: aggregator, abi: ORAQLE_ABI, functionName: "getCouncil" })) as Address[];
    nonce = (await publicClient.readContract({ address: aggregator, abi: ORAQLE_ABI, functionName: "govNonce" })) as bigint;
  }
  const ah = actionHash(act.type, act.params);
  const msg = govMessage({ chainId, aggregator, govNonce: nonce, actionHash: ah });
  if (!offline) {
    const onchainMsg = (await publicClient.readContract({ address: aggregator, abi: ORAQLE_ABI, functionName: "governanceMessage", args: [nonce, act.type, act.params] })) as Hex;
    if (onchainMsg.toLowerCase() !== msg.toLowerCase()) throw new Error(`governance message mismatch!\n local ${msg}\n chain ${onchainMsg}`);
  }
  console.log(`${act.desc}\n  aggregator ${aggregator} chain ${chainId} govNonce ${nonce}\n  actionHash ${ah}\n  message ${(msg.length - 2) / 2} B ${offline ? "" : "(== contract governanceMessage ✓)"}`);

  const wanted = (opt("signers") ?? "0,1,2").split(",").map(Number);
  const sigs: { memberIndex: number; signature: Hex }[] = [];
  for (const w of wanted) {
    const m = members[w];
    const idx = onchainCouncil.findIndex((a) => a.toLowerCase() === m.acc.evm.toLowerCase());
    if (idx < 0) { console.log(`  C${w} ${m.acc.evm} is not on the on-chain council — skipped`); continue; }
    const signature = mldsaSign(m.acc.pqc.secretKey, msg);
    let pk: Uint8Array | Hex = m.acc.pqc.publicKey;
    if (!offline) {
      const ks = await pqcKeyStatusEvm(m.acc.evm as Address);
      if (!ks.registered || !ks.possessionProven) console.log(`  WARNING C${w}: key not registered/proven on chain — the contract will reject it`);
      else pk = ks.pubkey;
    }
    const ok = mldsaVerify(pk, msg, signature);
    console.log(`  C${w} (member #${idx}) ML-DSA-87 sig ${(signature.length - 2) / 2} B, key ${pubkeyHash(pk).slice(0, 12)}…, local verify ${ok ? "✓" : "✗"}`);
    sigs.push({ memberIndex: idx, signature });
  }
  sigs.sort((a, b) => a.memberIndex - b.memberIndex);

  if (offline) {
    console.log(JSON.stringify({ actionType: act.type, params: act.params, nonce: nonce.toString(), sigs: sigs.map((s) => ({ memberIndex: s.memberIndex, signature: `${s.signature.slice(0, 18)}…(${(s.signature.length - 2) / 2} B)` })) }, null, 1));
    return;
  }

  const sender = await role((opt("sender") ?? "deployer") as RoleName);
  if (!flag("dry-run")) {
    const w = await windowStatus(sender.acc.cosmos);
    const admits = w.live && (w.allowedTargets.length === 0 || w.allowedTargets.some((t) => t.toLowerCase() === aggregator.toLowerCase()));
    if (!admits) await ensureWindow(sender.acc, { targets: [aggregator], maxTxs: 5n });
    else console.log(`  sender window: ${fmtWindow(w)}`);
  }
  const r = await sendContract({ account: sender.evm, address: aggregator, abi: ORAQLE_ABI, functionName: "executeGovernance", args: [act.type, act.params, sigs], dryRun: flag("dry-run") });
  console.log(r.ok ? (r.hash ? `  EXECUTED ${EXPLORER_TX}${r.hash} gas ${r.gasUsed}` : `  simulate OK — ${r.error}`) : `  FAILED ${r.reason ?? r.error}${r.refusal ? ` (window: ${r.refusal})` : ""}`);
  if (!r.ok) process.exitCode = 1;
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exitCode = 1; });

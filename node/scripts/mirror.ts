/**
 * mirror: copy the latest Oraqle round of each feed into QoreChain's Native lane. Calls
 * OraqleNativeMirror.mirror(feedId), which writes `{"record":{"note":"ORAQLE ETH/USD r<id> <price>"}}`
 * into the allowlisted `qday-receipts` CosmWasm contract through the CrossVM bridge (0x…0901),
 * in the same transaction. mirror() is permissionless; any account with an EVM window can call it.
 *
 *   npm run mirror                          ETH/USD and BTC/USD, as the deployer
 *   flags: --feeds ETH/USD --role deployer --dry-run
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { decodeEventLog, formatUnits, type Abi, type Address, type Hex } from "viem";
import { role, type RoleName } from "../src/accounts.js";
import { EXPLORER_TX, FEED_IDS, REPO_DIR, loadDeployments, type FeedName } from "../src/config.js";
import { publicClient, sendContract } from "../src/evm.js";
import { ensureWindow } from "../src/window.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const DRY = flag("dry-run");
const BRIDGE = "0x0000000000000000000000000000000000000901" as Address;

const ABI = JSON.parse(readFileSync(resolve(REPO_DIR, "contracts/abi/OraqleNativeMirror.json"), "utf8"));
const MIRROR_ABI = (Array.isArray(ABI) ? ABI : ABI.abi) as Abi;

async function main() {
  const d = loadDeployments() as Record<string, unknown>;
  const mirror = d.nativeMirror as Address | undefined;
  if (!mirror) throw new Error("nativeMirror not in deployments");
  const receipts = (await publicClient.readContract({ address: mirror, abi: MIRROR_ABI, functionName: "receipts" })) as string;
  console.log(`mirror ${mirror} -> Native contract ${receipts}`);

  const who = await role(opt("role", "deployer") as RoleName);
  console.log(`caller ${who.role} ${who.acc.cosmos} (${who.evm.address})`);
  if (!DRY) await ensureWindow(who.acc, { targets: [mirror, BRIDGE], maxTxs: 6n });

  for (const feed of opt("feeds", "ETH/USD,BTC/USD").split(",") as FeedName[]) {
    const id = FEED_IDS[feed];
    const last = (await publicClient.readContract({ address: mirror, abi: MIRROR_ABI, functionName: "lastMirroredRound", args: [id] })) as bigint;
    const r = await sendContract({ account: who.evm, address: mirror, abi: MIRROR_ABI, functionName: "mirror", args: [id], dryRun: DRY });
    console.log(`\n${feed}: last mirrored round ${last}\n  mirror(): ${r.ok ? "OK" : `FAILED ${r.reason ?? r.error}`}${r.hash ? `  ${EXPLORER_TX}${r.hash}` : ""}${r.gasUsed ? `  gas ${r.gasUsed}` : ""}`);
    if (!r.hash || !r.ok) continue;
    const rc = await publicClient.getTransactionReceipt({ hash: r.hash as Hex });
    for (const l of rc.logs) {
      if (l.address.toLowerCase() !== mirror.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: MIRROR_ABI, data: l.data, topics: l.topics }) as { eventName: string; args: Record<string, unknown> };
        if (ev.eventName !== "Mirrored") continue;
        const reply = ev.args.nativeReply as Hex;
        let text = "";
        try { text = Buffer.from(reply.slice(2), "hex").toString("utf8"); } catch { /* binary reply */ }
        console.log(`  Mirrored round ${ev.args.roundId} at ${formatUnits(ev.args.price as bigint, 8)}\n  note:  ${ev.args.note}\n  Native reply: ${text || reply}`);
      } catch { /* other event */ }
    }
  }
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exit(1); });

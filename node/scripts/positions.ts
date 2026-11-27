/**
 * positions: open honest CDP positions for the demo users on BOTH twins, so the Q-Day drill has
 * someone to (unjustly) liquidate. Each user deposits fETH into the Oraqle vault and the classic
 * vault and mints qUSD at about half of what the 150 % MCR allows (health ~300 %).
 *
 *   npm run positions                       alice + bob, 0.1 fETH per vault
 *   flags: --users alice,bob --collateral 0.1 --mint-fraction 0.5 --dry-run
 */
import { formatUnits, parseUnits, type Address } from "viem";
import { role, type RoleName } from "../src/accounts.js";
import { ERC20_ABI, VAULT_ABI } from "../src/abi.js";
import { EXPLORER_TX, loadDeployments, requireAddr } from "../src/config.js";
import { publicClient, sendContract } from "../src/evm.js";
import { ensureWindow } from "../src/window.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const DRY = flag("dry-run");

async function main() {
  const d = loadDeployments() as Record<string, unknown>;
  const vaults = [
    { name: "Oraqle vault ", address: requireAddr(d, "QVault") as Address },
    { name: "Classic vault", address: requireAddr(d, "QVaultClassic") as Address },
  ];
  const collateral = ((d.collateral as string) ?? "0x02292293c13880a26242690eb70a0e42B8E91c28") as Address;
  const amount = parseUnits(opt("collateral", "0.1"), 18);
  const fracBps = BigInt(Math.round(Number(opt("mint-fraction", "0.5")) * 10_000));

  for (const name of opt("users", "alice,bob").split(",") as RoleName[]) {
    const u = await role(name);
    console.log(`\n${name} ${u.evm.address}`);
    if (!DRY) await ensureWindow(u.acc, { targets: [collateral, ...vaults.map((v) => v.address)], maxTxs: 12n });

    for (const v of vaults) {
      const [col, debt] = (await publicClient.readContract({ address: v.address, abi: VAULT_ABI, functionName: "positionOf", args: [u.evm.address] })) as readonly [bigint, bigint, bigint];
      if (col > 0n && debt > 0n) { console.log(`  ${v.name}: already open (${formatUnits(col, 18)} fETH, ${formatUnits(debt, 18)} qUSD)`); continue; }
      const step = async (address: Address, abi: unknown, fn: string, args: readonly unknown[]) => {
        const r = await sendContract({ account: u.evm, address, abi: abi as never, functionName: fn, args, dryRun: DRY });
        console.log(`  ${v.name}: ${fn.padEnd(8)} ${r.ok ? "OK" : `FAILED ${r.reason ?? r.error}`}${r.hash ? `  ${EXPLORER_TX}${r.hash}` : ""}`);
        if (!r.ok && !DRY) throw new Error(`${fn} failed`);
      };
      if (col === 0n) {
        await step(collateral, ERC20_ABI, "approve", [v.address, amount]);
        await step(v.address, VAULT_ABI, "deposit", [amount]);
      }
      const max = DRY ? 0n : ((await publicClient.readContract({ address: v.address, abi: VAULT_ABI, functionName: "maxMintable", args: [u.evm.address] })) as bigint);
      const mint = (max * fracBps) / 10_000n;
      if (mint > 0n) await step(v.address, VAULT_ABI, "mint", [mint]);
      const [c2, d2, h2] = (await publicClient.readContract({ address: v.address, abi: VAULT_ABI, functionName: "positionOf", args: [u.evm.address] })) as readonly [bigint, bigint, bigint];
      console.log(`  ${v.name}: position ${formatUnits(c2, 18)} fETH, debt ${formatUnits(d2, 18)} qUSD, health ${Number(h2) / 100}%`);
    }
  }
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exit(1); });

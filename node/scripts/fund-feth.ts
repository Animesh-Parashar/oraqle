/**
 * fund-feth: turn the deployer's fETH bank coins (from the testnet faucet) into ERC-20 fETH held by
 * the demo users, with one hybrid-signed tx of MsgConvertCoin messages (sender = deployer qor1,
 * receiver = each user's 0x address).
 *
 *   npm run fund-feth -- --dry-run          simulate only
 *   npm run fund-feth                        alice 0.2, bob 0.2, attacker the rest
 *   flags: --alice 0.2 --bob 0.2
 */
import { formatUnits, parseUnits } from "viem";
import { role } from "../src/accounts.js";
import { bankBalance, convertCoinMsg, sendNative } from "../src/chain.js";
import { nativeFee } from "../src/config.js";
import { ERC20_ABI } from "../src/abi.js";
import { publicClient } from "../src/evm.js";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };

const FETH = "0x02292293c13880a26242690eb70a0e42B8E91c28" as const;
const DENOM = `erc20:${FETH}`; // case-sensitive EIP-55 spelling
const fmt = (w: bigint) => `${formatUnits(w, 18)} fETH`;

async function main() {
  const dep = await role("deployer");
  const [alice, bob, attacker] = await Promise.all([role("alice"), role("bob"), role("attacker")]);
  const bank = await bankBalance(dep.acc.cosmos, DENOM);
  console.log(`deployer ${dep.acc.cosmos} holds ${fmt(bank)} as bank coin (${DENOM})`);

  const a = parseUnits(opt("alice", "0.2"), 18);
  const b = parseUnits(opt("bob", "0.2"), 18);
  let rest = bank - a - b;
  if (rest < 0n) {
    if (!flag("dry-run")) throw new Error(`need at least ${fmt(a + b)} + attacker dust; send fETH to ${dep.acc.cosmos} first`);
    console.log("  (dry-run with an empty balance: simulating anyway to check the message encoding)");
    rest = parseUnits("0.01", 18);
  }
  const plan = [
    { who: alice, amt: a },
    { who: bob, amt: b },
    { who: attacker, amt: rest },
  ].filter((p) => p.amt > 0n);
  for (const p of plan) console.log(`  ${p.who.role.padEnd(9)} ${p.who.evm.address}  <- ${fmt(p.amt)}`);

  const msgs = plan.map((p) => convertCoinMsg(dep.acc.cosmos, p.who.evm.address, DENOM, p.amt));
  const res = await sendNative(dep.acc, "hybrid", msgs, {
    dryRun: flag("dry-run"),
    label: `MsgConvertCoin x${msgs.length}`,
    fee: nativeFee(BigInt(600_000 * msgs.length) + 400_000n), // ~432k gas each + hybrid verify
  });
  if (res.result) {
    await new Promise((r) => setTimeout(r, 4000));
    for (const p of plan) {
      const bal = (await publicClient.readContract({ address: FETH, abi: ERC20_ABI, functionName: "balanceOf", args: [p.who.evm.address] })) as bigint;
      console.log(`  ${p.who.role.padEnd(9)} ERC-20 balance now ${fmt(bal)}`);
    }
  }
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exit(1); });

/**
 * verify-round: independently re-verify a finalized Oraqle round from public chain data.
 *
 * Finds the round's transmit() transaction, decodes every observation, rebuilds the 137-byte
 * observation message, reads each reporter's ML-DSA-87 key from the pqcKeyStatus precompile and
 * runs ML-DSA-87 verification locally. Trusts nothing but the RPC; no mnemonic needed.
 *
 *   npm run verify-round -- ETH/USD 3
 *   npm run verify-round -- BTC/USD            latest round
 *   flags: --tamper   flip one bit of each signature first (every row must then fail)
 *
 * Exit code 0 when every observation verifies and the median matches the stored price.
 */
import { decodeFunctionData, formatUnits, keccak256, type Address, type Hex } from "viem";
import { ORAQLE_ABI } from "../src/abi.js";
import { EVM_CHAIN_ID, EXPLORER_TX, FEED_IDS, loadDeployments, requireAddr, type FeedName } from "../src/config.js";
import { publicClient, pqcKeyStatusEvm } from "../src/evm.js";
import { MLDSA87_PK_BYTES, MLDSA87_SIG_BYTES, mldsaVerify, observationMessage } from "../src/message.js";

const argv = process.argv.slice(2);
const pos = argv.filter((a) => !a.startsWith("--"));
const TAMPER = argv.includes("--tamper");

interface StoredRound { roundId: bigint; price: bigint; updatedAt: bigint; signerBitmap: number }
interface Obs { reporterIndex: number; price: bigint; observedAt: bigint; signature: Hex }

/** Binary-search the first block whose timestamp is >= ts (the round was stored at block.timestamp). */
async function blockAt(ts: bigint, from: bigint): Promise<bigint> {
  let lo = from, hi = await publicClient.getBlockNumber();
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const b = await publicClient.getBlock({ blockNumber: mid });
    if (b.timestamp < ts) lo = mid + 1n; else hi = mid;
  }
  return lo;
}

function median(xs: bigint[]): bigint {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2n;
}

async function main() {
  const feed = (pos[0] ?? "ETH/USD") as FeedName;
  const feedId = FEED_IDS[feed];
  if (!feedId) throw new Error(`unknown feed ${feed} (use ETH/USD or BTC/USD)`);
  const d = loadDeployments() as Record<string, any>;
  const oracle = requireAddr(d as never, "OraqleAggregator") as Address;
  // Public nodes prune old blocks: search from the deployment block (diana.json), not from genesis.
  const deployBlock = BigInt(d.contracts?.oraqleAggregator?.block ?? 0);

  const roundId = pos[1] ? BigInt(pos[1]) : ((await publicClient.readContract({ address: oracle, abi: ORAQLE_ABI, functionName: "latestRound", args: [feedId] })) as readonly [bigint, bigint, bigint])[0];
  const r = (await publicClient.readContract({ address: oracle, abi: ORAQLE_ABI, functionName: "getRound", args: [feedId, roundId] })) as unknown as StoredRound;
  if (r.updatedAt === 0n) throw new Error(`${feed} round ${roundId} does not exist`);
  console.log(`${feed} round ${roundId}: stored price ${formatUnits(r.price, 8)}, finalized ${new Date(Number(r.updatedAt) * 1000).toISOString()}`);

  // Locate the RoundFinalized log, then the transmit() transaction that emitted it.
  const near = await blockAt(r.updatedAt, deployBlock || (await publicClient.getBlockNumber()) - 500_000n);
  const logs: { transactionHash: Hex | null; blockNumber: bigint | null }[] = await publicClient.getLogs({
    address: oracle,
    event: ORAQLE_ABI.find((x) => x.type === "event" && x.name === "RoundFinalized") as never,
    args: { feedId, roundId } as never,
    fromBlock: near - 3n, toBlock: near + 3n,
  });
  if (!logs.length) throw new Error(`RoundFinalized not found near block ${near}`);
  const txHash = logs[0].transactionHash as Hex;
  const block = logs[0].blockNumber as bigint;
  const tx = await publicClient.getTransaction({ hash: txHash });
  const { functionName, args } = decodeFunctionData({ abi: ORAQLE_ABI, data: tx.input });
  if (functionName !== "transmit") throw new Error(`tx ${txHash} is ${functionName}, not transmit`);
  const obs = (args as unknown as [Hex, bigint, Obs[]])[2];
  console.log(`tx ${EXPLORER_TX}${txHash} (block ${block}), ${obs.length} observations${TAMPER ? ", TAMPERED: one bit flipped in each signature" : ""}\n`);

  // Reporter set and keys as of that block (fall back to latest state if the node is pruned).
  const at = async <T>(f: (b?: bigint) => Promise<T>) => { try { return await f(block); } catch { return f(undefined); } };
  const reporters = await at((b) => publicClient.readContract({ address: oracle, abi: ORAQLE_ABI, functionName: "getReporters", blockNumber: b }) as Promise<readonly Address[]>);

  let good = 0;
  for (const o of obs) {
    const reporter = reporters[o.reporterIndex];
    const key = await pqcKeyStatusEvm(reporter);
    const message = observationMessage({ chainId: EVM_CHAIN_ID, aggregator: oracle, feedId, roundId, price: o.price, observedAt: o.observedAt });
    const onchainMsg = (await publicClient.readContract({ address: oracle, abi: ORAQLE_ABI, functionName: "observationMessage", args: [feedId, roundId, o.price, o.observedAt] })) as Hex;
    let sig = o.signature;
    if (TAMPER) sig = (sig.slice(0, 10) + (parseInt(sig.slice(10, 12), 16) ^ 1).toString(16).padStart(2, "0") + sig.slice(12)) as Hex;

    const keyOk = key.registered && key.algorithmId === 1 && key.possessionProven && (key.pubkey.length - 2) / 2 === MLDSA87_PK_BYTES;
    const sigLenOk = (sig.length - 2) / 2 === MLDSA87_SIG_BYTES;
    const msgOk = message.toLowerCase() === onchainMsg.toLowerCase();
    const sigOk = keyOk && sigLenOk && mldsaVerify(key.pubkey, message, sig);
    if (keyOk && msgOk && sigOk) good++;
    console.log(
      `R${o.reporterIndex} ${reporter}  price ${formatUnits(o.price, 8).padEnd(14)} ` +
      `key ${keyOk ? "OK" : "BAD"} (${keccak256(key.pubkey).slice(0, 10)})  msg ${msgOk ? "OK" : "MISMATCH"}  ML-DSA-87 ${sigOk ? "VALID" : "INVALID"}`,
    );
  }

  const med = median(obs.map((o) => o.price));
  const medOk = med === r.price;
  console.log(`\n${good}/${obs.length} signatures valid; median ${formatUnits(med, 8)} ${medOk ? "matches" : "DOES NOT match"} the stored price`);
  if (good !== obs.length || !medOk) process.exitCode = 1;
}

main().catch((e) => { console.error(`error: ${e instanceof Error ? e.message : e}`); process.exit(1); });

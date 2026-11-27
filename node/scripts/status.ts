export {};
/**
 * status: account / PQ key / window / balance for every role (REST, with explorer fallback),
 * plus EVM nonce & balance and the aggregators' latest rounds when deployed.
 *   npm run status [-- --fallback]   (--fallback forces the explorer LCD proxy)
 */
if (process.argv.includes("--fallback")) process.env.ORAQLE_REST_MODE = "fallback";
const { allRoles } = await import("../src/accounts.js");
const { accountSeq, balanceUqor, pqcReady, windowStatus, latestHeight } = await import("../src/chain.js");
const { fmtWindow } = await import("../src/window.js");
const { publicClient, pqcKeyStatusEvm } = await import("../src/evm.js");
const { FEEDS, FEED_IDS, REST, loadDeployments } = await import("../src/config.js");
const { ORAQLE_ABI, CLASSIC_ABI, ABI_SOURCE } = await import("../src/abi.js");
const { formatPrice } = await import("../src/sources.js");
const { formatEther } = await import("viem");

const roles = await allRoles();
console.log(`REST ${process.env.ORAQLE_REST_MODE === "fallback" ? "(explorer fallback)" : REST}; height ${await latestHeight().catch(() => "?")}; EVM block ${await publicClient.getBlockNumber().catch(() => "?")}\n`);
console.log(`${"role".padEnd(12)}${"acct#/seq".padEnd(14)}${"balance".padStart(16)}  ${"PQ key".padEnd(26)}${"evm pqcKeyStatus".padEnd(20)}window`);
for (const r of roles) {
  const [seq, bal, pq, w, ks] = await Promise.all([
    accountSeq(r.acc.cosmos).catch((e) => e as Error),
    balanceUqor(r.acc.cosmos).catch(() => -1n),
    pqcReady(r.acc).catch((e) => e as Error),
    windowStatus(r.acc.cosmos).catch((e) => e as Error),
    pqcKeyStatusEvm(r.acc.evm as `0x${string}`).catch(() => undefined),
  ]);
  const seqS = seq instanceof Error ? "ERR" : seq.exists ? `${seq.accountNumber}/${seq.sequence}` : "not on chain";
  const pqS = pq instanceof Error ? `ERR ${pq.message.slice(0, 20)}` : !pq.registered ? "none" : `yes${pq.mine === false ? " (FOREIGN)" : ""}${pq.proven ? " proven" : pq.proven === false ? " UNPROVEN" : ""} alg${pq.algorithmId ?? "?"}`;
  const ksS = ks ? (ks.registered ? `reg alg${ks.algorithmId} ${(ks.pubkey.length - 2) / 2}B${ks.possessionProven ? " ✓" : ""}` : "none") : "?";
  const wS = w instanceof Error ? `ERR ${w.message.slice(0, 30)}` : fmtWindow(w);
  console.log(`${r.role.padEnd(12)}${seqS.padEnd(14)}${(bal < 0n ? "?" : `${(Number(bal) / 1e6).toFixed(3)} QOR`).padStart(16)}  ${pqS.padEnd(26)}${ksS.padEnd(20)}${wS}`);
}

const d = loadDeployments();
console.log(`\nABIs: ${JSON.stringify(ABI_SOURCE)}`);
for (const [name, addr, abi] of [["OraqleAggregator", d.OraqleAggregator, ORAQLE_ABI], ["ClassicAggregator", d.ClassicAggregator, CLASSIC_ABI]] as const) {
  if (!addr) { console.log(`${name}: not deployed`); continue; }
  for (const f of FEEDS) {
    try {
      const [rid, p, at] = (await publicClient.readContract({ address: addr, abi: abi as typeof ORAQLE_ABI, functionName: "latestRound", args: [FEED_IDS[f]] })) as readonly [bigint, bigint, bigint];
      console.log(`${name} ${f}: round ${rid} price ${formatPrice(p)} updated ${at ? new Date(Number(at) * 1000).toISOString() : "-"}`);
    } catch (e) { console.log(`${name} ${f}: ${(e as Error).message.split("\n")[0]}`); }
  }
}
const t = roles.find((r) => r.role === "transmitter")!;
console.log(`\ntransmitter EVM: nonce ${await publicClient.getTransactionCount({ address: t.acc.evm as `0x${string}` }).catch(() => "?")}, balance ${formatEther(await publicClient.getBalance({ address: t.acc.evm as `0x${string}` }).catch(() => 0n))} QOR`);

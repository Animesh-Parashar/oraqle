/**
 * probe: validate live reads against any existing account (no keys needed).
 *   npm run probe -- qor1...   account number/sequence, balance, PQ key, window — via the primary
 *                              REST and via the explorer fallback — plus EVM pqcKeyStatus.
 */
export {};
const addr = process.argv[2];
if (!addr?.startsWith("qor1")) { console.error("usage: npm run probe -- <qor1 address>"); process.exit(1); }
const { bech32ToHex } = await import("@qorechain/sdk");
const { REST, REST_FALLBACK } = await import("../src/config.js");
const { pqcKeyStatusEvm, publicClient } = await import("../src/evm.js");
const { fmtWindow } = await import("../src/window.js");
const { getAddress } = await import("viem");

const evm = getAddress(bech32ToHex(addr) as `0x${string}`);
console.log(`${addr} = ${evm}`);
for (const mode of ["primary", "fallback"]) {
  const chain = await import("../src/chain.js");
  chain.setRestFallback(mode === "fallback");
  const t0 = Date.now();
  try {
    const [seq, bal, pq, w] = await Promise.all([chain.accountSeq(addr), chain.balanceUqor(addr), chain.pqcStatus(addr), chain.windowStatus(addr)]);
    console.log(`[${mode} ${mode === "primary" ? REST : REST_FALLBACK}] ${Date.now() - t0}ms`);
    console.log(`  account #${seq.accountNumber} seq ${seq.sequence} exists=${seq.exists}; balance ${Number(bal) / 1e6} QOR`);
    console.log(`  PQ: registered=${pq.registered} alg=${pq.algorithmId} proven=${pq.possessionProven} pubkey ${pq.pubkey ? `${pq.pubkey.length} chars` : "-"}`);
    console.log(`  window: ${fmtWindow(w)} (opened ${w.openedHeight}, expiry ${w.expiryHeight})`);
  } catch (e) {
    console.log(`[${mode}] ERROR ${(e as Error).message}`);
  }
}
const ks = await pqcKeyStatusEvm(evm);
console.log(`EVM pqcKeyStatus: registered=${ks.registered} alg=${ks.algorithmId} pubkey=${(ks.pubkey.length - 2) / 2} B proven=${ks.possessionProven}`);
console.log(`EVM nonce ${await publicClient.getTransactionCount({ address: evm })}`);

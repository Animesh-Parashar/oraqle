# Oraqle dashboard (`app/`)

The Oraqle dashboard is a static web app (Vite, React, TypeScript and viem). It reads everything straight from the
QoreChain EVM JSON-RPC: `eth_call` for state and paginated `eth_getLogs` for history. There is no backend
and no indexer. Every ML-DSA-87 signature in a round is re-verified **in the browser** with
[`@qorechain/pqc`](https://www.npmjs.com/package/@qorechain/pqc).

```bash
npm install
npm run dev        # http://localhost:5173  (add ?demo=1 to force demo data)
npm run build      # type-checks (tsc) and builds to dist/
npm run preview
```

`predev` and `prebuild` run `scripts/sync-deployments.mjs`, which copies:

| from | to | used for |
|---|---|---|
| `../contracts/abi/{OraqleAggregator,ClassicAggregator,QVault,QUSD}.json` | `src/abi-compiled/` (bundled) | decoding calls and events |
| `../{contracts,node,}/deployments/diana.json` | `public/deployments/` (fetched at runtime) | contract addresses and the first block to scan |
| `../{contracts,node,}/deployments/attack-log.json` | `public/deployments/` | Q-Day Lab timeline |

Because addresses and the attack log are fetched at runtime, you can redeploy or re-run the attack, then run `npm run sync`
and refresh the page. No rebuild is needed. You can also edit `dist/deployments/*.json` directly on a deployed site.

## Pages

| route | what it shows |
|---|---|
| `#/` | Hero (the 3-line pitch), live ETH/USD and BTC/USD tickers, how a round is accepted, a byte-size comparison (4,627-B ML-DSA-87 signature vs 65-B ECDSA), and the PQ council with no owner. |
| `#/feeds` | Latest price per feed, a sparkline, round history with the signer bitmap (R0…R4), tx links and links to the inspector. |
| `#/round/:feed/:roundId` | **Round Inspector.** Fetches the `transmit()` tx, decodes the observations, rebuilds the 137-byte `observationMessage` locally (cross-checked against the contract's `observationMessage()`), reads each reporter's key from `pqcKeyStatus` (`0x…0a02`) and runs `mldsa87.verify` in the browser one signature at a time. The **tamper test** flips one bit of the price or the signature, and every row turns FORGED. |
| `#/reporters` | Reporters and council: 0x and qor1 addresses, key registered / algorithm / possession proven, 2,592-B key, fingerprint (`keccak256(pubkey)`), observations accepted and last seen. |
| `#/qday` | **Q-Day Lab.** The classic (ECDSA) twin and Oraqle side by side: price, log-scale history, vault collateral at the true price, qUSD supply, bad debt and honest users liquidated. Below that, the `attack-log.json` timeline (attempt → result → tx). **Replay** reveals the steps one by one. |
| `#/vault` | qUSD vault and qUSD-classic vault: oracle price, totals, positions (`positionOf`) and liquidations. The page is read-only. |

## Live vs demo

The app uses **demo mode** when `?demo=1` is in the URL (before or after the `#`), when `VITE_DEMO=1`, or when
`diana.json` is missing (all addresses are zero). The chip in the header shows the mode, and you can click it to switch.
`?demo=0` forces live mode.

The demo data is deterministic and driven by the clock: a new round arrives every 20 s. The demo is a simulated chain, but
the **crypto is real**. The demo reporter keys are genuine ML-DSA-87 keys from fixed seeds, the Round Inspector signs the
exact observation bytes in the browser, and then verifies them, so the tamper test really fails.
In the demo, the Q-Day Lab twin state follows the replay step.

## `attack-log.json` format

The normalizer (`src/data/attackLog.ts`) is tolerant. This is the preferred shape:

```json
{ "generatedAt": "2026-11-21T14:02:11Z",
  "steps": [
    { "target": "classic", "title": "Forge ETH/USD = $1.00", "detail": "signed with leaked R0..R2 ECDSA keys",
      "success": true, "result": "Round finalized at $1.00", "txHash": "0x…" },
    { "target": "oraqle", "title": "Forge ETH/USD = $1.00", "success": false,
      "result": "Reverted", "error": "BadSignature(0)", "txHash": "0x…" } ] }
```

The normalizer also accepts a root array; the keys `entries`, `attacks`, `attempts` or `log`; `{classic:[…], oraqle:[…]}`; and the aliases
`status`/`outcome`/`reverted`, `tx`/`hash`, `twin`/`oracle`/`contract`, `reason`/`revertReason`.

## Configuration (`.env`, all optional)

| var | default |
|---|---|
| `VITE_RPC_URL` | `https://evm-testnet.qore.host` |
| `VITE_EXPLORER_URL` | `https://explore.qore.network` (tx links `/tx/<hash>`; switch the explorer to testnet) |
| `VITE_LOG_LOOKBACK` | `100000` blocks, used only when `diana.json` has no deploy blocks |
| `VITE_DEMO` | `0` |
| `BASE_PATH` (build) | `./`, which is relative and works on any GitHub Pages path. Example: `BASE_PATH=/oraqle/ npm run build` |

Routing uses a hash router, so GitHub Pages needs no 404 rewrites. To deploy, publish `dist/`.

## Code map

```
src/config.ts          RPC, chain, precompile addresses, feed ids, demo detection
src/abi.ts             compiled ABIs (src/abi-compiled) + hand-written fallback fragments
src/deployments.ts     placeholder addresses + tolerant diana.json normalizer
src/data/live.ts       chain reader: incremental ≤10k-block getLogs scanner, eth_call reads, tx decoding
src/data/demo.ts       demo data source (real ML-DSA-87 crypto)
src/lib/obs.ts         observationMessage packing (byte-exact mirror of the contract) + field layout
src/pages/*            the five pages + landing
```

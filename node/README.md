# Oraqle node (off-chain)

Reporters that sign price observations with **ML-DSA-87**, a permissionless transmitter that submits them to
`OraqleAggregator` (verified on chain by `pqcVerify`) and, for the demo, the same prices with secp256k1
signatures to the classical twin `ClassicAggregator`. Plus scripts for account setup, EVM windows, PQ-council
governance and the Q-Day attack.

TypeScript, ESM, Node 20+, run with `tsx`. Built on `@qorechain/sdk` 0.14.0 (`deriveUnifiedAccount`,
`EthNativeSigner`, `openEvmWindowMsg`, `buildRegisterPqcKeyMsg`, `signProofOfPossession`, `fetchEvmWindow`,
`fetchPqcStatus`), `@qorechain/pqc` 0.2.3 (`mldsa87`), `@qorechain/evm` 0.14.0 (`evmWindowCost`) and viem.
Window handling follows the EVM window recipe from QoreChain's Build Before Q-Day workshop 2
([`scripts/window.ts`](https://github.com/qorechain/build-before-qday/blob/main/workshop-2/01-qday-vault/scripts/window.ts), Apache-2.0).

## Setup

```bash
cd node
npm install
cp .env.example .env            # then set ORAQLE_MNEMONIC (npm run accounts -- --new prints a fresh one)
npm run accounts                # role table: role, HD index, qor1, 0x
npm test                        # offline unit tests (vitest)
```

Roles, HD path m/44'/60'/0'/0/i: 0 deployer, 1 transmitter, 2–6 reporters R0–R4, 7–9 council C0–C2,
10 attacker, 11 alice, 12 bob.

### Endpoints (all env-configurable)

| env | default | |
|---|---|---|
| `ORAQLE_REST` | `https://api-testnet.qore.host` | LCD; GETs fall back automatically to the explorer proxy |
| `ORAQLE_REST_FALLBACK` | `https://explore.qore.network/api/lcd` | read-only, sends `Cookie: qore-network=testnet` |
| `ORAQLE_REST_MODE=fallback` | | force reads through the proxy |
| `ORAQLE_RPC` | `https://rpc-testnet.qore.host` | broadcasts (`ORAQLE_BROADCAST=rest` posts to the LCD instead) |
| `ORAQLE_EVM` | `https://evm-testnet.qore.host` | |

Contract addresses come from `contracts/deployments/diana.json` (or `deployments/diana.json`, or
`ORAQLE_DEPLOYMENTS`), overridable with `ORAQLE_ORACLE` / `ORAQLE_CLASSIC`. ABIs are read from
`contracts/abi/*.json` when present, otherwise from the hand-written fragments in `src/abi.ts`.

## Bring-up on qorechain-diana

```bash
npm run setup -- --plan          # how much QOR the deployer needs in total (prints its qor1 address)
npm run setup -- --dry-run       # build + sign (+ simulate) every tx, broadcast nothing
npm run setup                    # deployer registers its PQ key, one multi-send funds all roles,
                                 # every role registers its ML-DSA-87 key (with proof of possession). Idempotent.
npm run window -- --role deployer --targets none     # unscoped window for deploys, then deploy from contracts/
npm run setup -- --windows       # transmitter window scoped to [OraqleAggregator, ClassicAggregator]
npm run window -- --reporters-consent                # see "Classic twin and ecrecover" below
npm run status                   # balances, PQ keys, windows, latest rounds (add -- --fallback to use the proxy)
```

## Running the oracle

```bash
npm run prices                   # all 7 sources, both feeds, + the reporter subsets
npm run prices -- --reporter 2   # what reporter R2 would report
npm run up                       # 5 reporters (ports 7000,7010,…,7040) + transmitter, colored logs
npm run up -- --rounds 2         # demo burst: stop after 2 transmitted rounds
npm run transmitter -- --force   # one round for every feed right now, then exit
npm run transmitter -- --once    # one pass (only transmits if heartbeat/deviation is due)
npm run transmitter -- --dry-run # collect + verify + simulate, no tx, no window
npm run reporter -- --index 0    # a single reporter
```

Reporter API: `GET /observation?feed=ETH/USD&round=N[&classicRound=M]`, `GET /price?feed=…` (unsigned),
`GET /health`.

- **Sources**: Binance, Coinbase, Kraken, OKX, Bybit, Bitstamp, Gemini; no API keys. Binance/OKX/Bybit are
  USDT pairs used as a USD proxy. Reporter *i* uses sources {i, i+2, i+4} mod 7 (five distinct subsets, all
  seven sources covered) and takes the median; if fewer than 2 of its own answer it tops up from the others and
  flags `fallback: true`. Prices are int with 8 decimals, parsed exactly from decimal strings.
- **Anti-equivocation**: every signed (aggregator, feed, round) is persisted to `data/reporter-<i>.json`
  before the signature is released; repeats return the stored observation. A reporter re-signs a round only
  when its previous observation has expired on chain (older than `ORAQLE_MAX_OBS_AGE` + 30 s), and only for
  round = latest + 1.
- **Transmitter**: heartbeat `ORAQLE_HEARTBEAT` (default 3300 s: inside the vault's 3600 s `maxStale`, and
  cheap) or deviation ≥ `ORAQLE_DEVIATION_BPS` (default 50 = 0.5 %). Every observation's ML-DSA-87
  signature is checked locally against the reporter's **on-chain** key (`pqcKeyStatus`) before it is
  submitted. Gas: `eth_estimateGas` × 1.3 (estimates are not charged to the window), EIP-1559 fee cap
  1.5 × baseFee + tip (`ORAQLE_TX_TYPE=legacy` for type-0 at `eth_gasPrice`). A window refusal
  ("Missing or invalid parameters") re-opens the scoped window and retries once.

## Governance (PQ council, no owner)

```bash
npm run gov -- pause true                    # C0..C2 sign with ML-DSA-87, deployer submits
npm run gov -- set-thresholds 3 4 --signers 0,2
npm run gov -- set-feed ETH/USD true 300 600 1000
npm run gov -- add-reporter 0x…  |  remove-reporter 0x…  |  set-council 0xA,0xB,0xC 2
npm run gov -- pause true --offline          # no chain: build, sign, verify, print
```

The governance message is compared byte for byte with the contract's `governanceMessage` view before signing.

## Q-Day attack

```bash
npm run attack                   # live: classic twin pumped/dumped/liquidated; every Oraqle attempt reverts
npm run attack -- --simulate-only
```

Writes `attack-log.json` next to the deployments JSON (timeline for the dashboard's Q-Day Lab). Leaked keys are
read from `docs/LEAKED_KEYS.md` (falls back to deriving them from the demo mnemonic). The attacker needs fETH
dust (`--collateral 0.01`) for the mint step and Alice needs an open classic-vault position for the liquidation.

## Verify a round yourself

```bash
npm run verify-round -- ETH/USD 3        # any finalized round; omit the number for the latest
npm run verify-round -- ETH/USD 3 --tamper
```

Needs no mnemonic. It finds the round's `transmit()` transaction, decodes the observations, rebuilds each
137-byte message (and checks it against the contract's `observationMessage` view), reads each reporter's key from
`pqcKeyStatus` and runs ML-DSA-87 verification locally. It then checks that the median equals the stored price. `--tamper` flips
one bit of every signature first, and every row must fail. The exit code is 0 only when everything verifies.

## CrossVM mirror

```bash
npm run mirror                   # latest ETH/USD and BTC/USD rounds -> qday-receipts (CosmWasm), one tx each
npm run mirror -- --feeds ETH/USD --dry-run
```

`OraqleNativeMirror.mirror(feedId)` is permissionless and mirrors each round at most once. The caller needs an
EVM window that admits the mirror and the CrossVM bridge (0x…0901); the script opens one. The Native
contract's reply (its stored record) is printed from the `Mirrored` event.

## Classic twin and ecrecover (QoreChain v3.2.8)

From v3.2.8, `ecrecover` of a signature made by an account **that holds a usable PQ key** succeeds only
while that account's own live window admits the verifying contract. Reporters R0–R4 register PQ keys (Oraqle
needs them), so the ClassicAggregator only accepts their secp256k1 signatures while each reporter has a window
listing it: `npm run window -- --reporters-consent` (1 tx / 1 uqor bounds: it can't spend). Without that,
classic transmits and the attack's A1/A3 fail. That is QoreChain's own protection: a classical-signature oracle on QoreChain needs these standing
consent windows, while Oraqle needs none.

## Tests

```bash
npm test                                         # unit: packing vectors, ML-DSA, EIP-191, sources, reporter, decisions, tx building
(cd ../contracts && npx hardhat node --port 8645) &
npm run test:local                               # byte-exact cross-check against the compiled contracts and a full
                                                 # local e2e: 5 reporters -> transmitter -> both aggregators, then attack.ts
```
`npm run probe -- qor1…` checks live REST reads (primary and proxy) and `pqcKeyStatus` for any account.

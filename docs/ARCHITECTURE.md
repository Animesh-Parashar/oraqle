# Architecture

```mermaid
flowchart LR
  subgraph off["Off chain (node/)"]
    EX["7 exchanges<br/>Binance, Coinbase, Kraken,<br/>OKX, Bybit, Bitstamp, Gemini"]
    R["5 reporters<br/>median of 3 sources each<br/>sign with ML-DSA-87"]
    T["Transmitter<br/>(permissionless)"]
    EX --> R --> T
  end
  subgraph evm["QoreChain EVM lane"]
    OA["OraqleAggregator<br/>k-of-n, median"]
    PV["pqcVerify<br/>0x…0a01"]
    PK["pqcKeyStatus<br/>0x…0a02"]
    V["QVault + qUSD"]
    M["OraqleNativeMirror"]
    BR["CrossVM bridge<br/>0x…0901"]
    OA -- "verify each signature" --> PV
    OA -- "reporter key, live" --> PK
    V -- "latestRoundData" --> OA
    M -- "latestRound" --> OA
    M --> BR
  end
  subgraph native["QoreChain Native lane"]
    REG["PQC key registry"]
    QR["qday-receipts<br/>(CosmWasm)"]
  end
  T -- "transmit(feed, round, obs[])" --> OA
  PK -. reads .-> REG
  BR --> QR
  C["PQ council<br/>2-of-3 ML-DSA-87"] -- "executeGovernance" --> OA
  D["Dashboard (app/)<br/>re-verifies in the browser"] -. "eth_call / eth_getLogs" .-> OA
```

Oraqle has three parts: Solidity contracts on QoreChain's EVM lane, a TypeScript node that runs the reporters
and the transmitter, and a static dashboard. There is no backend and no indexer. Everything the dashboard
shows comes from the chain.

## One round, step by step

1. **Observe.** Reporter *i* fetches the price from three of the seven exchanges (sources {i, i+2, i+4} mod 7,
   so the five reporters cover all seven) and takes the median. Prices are integers with 8 decimals.
2. **Sign.** The reporter packs the 137-byte observation message:

   ```
   "ORAQLE:obs:v1" ‖ chainid ‖ aggregator ‖ feedId ‖ roundId ‖ price ‖ observedAt
   ```

   It signs the message with its ML-DSA-87 key (`@qorechain/pqc`) and persists the (aggregator, feed, round)
   before releasing the 4,627-byte signature.
3. **Collect.** The transmitter asks every reporter for round `latest + 1`. It checks each signature locally
   against the reporter's key **as registered on chain** (`pqcKeyStatus`), so it never pays for a round that
   would revert.
4. **Transmit.** When the heartbeat (55 min) or a 0.5 % deviation is due, the transmitter calls
   `transmit(feedId, roundId, observations[])` from inside a scoped EVM window that only admits the two oracle
   contracts.
5. **Verify on chain.** For each observation, `OraqleAggregator` checks the freshness and ordering rules, reads the
   reporter's key from `pqcKeyStatus` (registered, ML-DSA-87, possession proven, 2,592 bytes), rebuilds the
   message and calls `pqcVerify`. Any failure reverts the whole round.
6. **Finalize.** The median becomes the round price. A move of more than 10 % needs 4 observations instead of 3.
   `RoundFinalized` records the signer bitmap and the transmitter.
7. **Consume.** `QVault` reads `latestRoundData` and rejects prices older than an hour.

## Contracts

| Contract | Role |
|---|---|
| `AggregatorBase` | Shared round logic: sequencing, ordering, freshness, median, circuit breaker, storage and views. |
| `OraqleAggregator` | Post-quantum twin: ML-DSA-87 through `pqcVerify`, keys from `pqcKeyStatus`, PQ council governance, no owner. |
| `ClassicAggregator` | Classical twin: ECDSA through `ecrecover`, with an `owner`. It runs the **same** rules; only signature verification differs. |
| `QVault` / `QUSD` | Reference consumer: a single-collateral CDP (fETH in, qUSD out; MCR 150 %, liquidation at 120 %). One vault per twin. |
| `OraqleNativeMirror` | Copies the latest Oraqle round into the allowlisted `qday-receipts` CosmWasm contract through the CrossVM bridge, in one transaction. |
| `lib/QorePQC` | Fail-closed wrappers for the two PQC precompiles. |

Details, message layouts and gas figures are in [contracts/README.md](../contracts/README.md).

### Why two twins and a vault

The comparison is only fair if everything except the signature scheme is identical. Both aggregators
inherit `AggregatorBase` and are fed by the same reporters with the same prices, so in normal operation
they agree. Each twin has its own vault, so a forged price has visible consequences: unbacked stablecoins and
honest users liquidated. On Q-Day the classic twin is drained and Oraqle is not. That difference comes from
the signature scheme alone.

## Keys and accounts on QoreChain

QoreChain accounts are *hybrid*. Each one has a secp256k1 key and can register an ML-DSA-87 key with proof of
possession. All 13 demo accounts (deployer, transmitter, 5 reporters, 3 council members, attacker and two
users) come from one mnemonic and have registered their PQC keys.

- **Native transactions** (registering keys, funding, opening windows, converting fETH) are signed with both
  keys at once.
- **EVM transactions** from a PQC-registered account run only inside an **EVM window**: a hybrid-signed
  permission that limits the contracts, number of transactions and spend allowed, for about 5 hours. The
  deployer uses an unscoped window, the transmitter a window scoped to the two aggregators, and the demo
  users windows scoped to fETH and the vaults.
- **Reporters never send transactions.** They only sign observations. Their ML-DSA-87 keys are registered so
  that `pqcKeyStatus` can serve them to the contract.

## Governance

`executeGovernance(actionType, params, signatures[])` needs ML-DSA-87 signatures from `councilThreshold` council
members over:

```
"ORAQLE:gov:v1" ‖ chainid ‖ aggregator ‖ govNonce ‖ keccak256(abi.encode(actionType, params))
```

The actions are: add or remove a reporter, set the thresholds, configure a feed, pause or unpause, and replace
the council. Anyone can submit the transaction, because the signatures carry the authority.
`npm run gov` in `node/` builds, signs, checks and submits these transactions.

## Node (`node/`)

| Command | What it does |
|---|---|
| `npm run setup` | Funds all roles in one multi-send and registers every role's ML-DSA-87 key with proof of possession. |
| `npm run window` | Opens EVM windows (scoped, unscoped, or reporter consent windows for the classic twin). |
| `npm run up` | Starts 5 reporters (HTTP on ports 7000–7040) and the transmitter. |
| `npm run gov` | PQ council governance. |
| `npm run fund-feth` / `npm run positions` | Converts faucet fETH into ERC-20 for the demo users and opens their vault positions. |
| `npm run attack` | The Q-Day drill, which writes `contracts/deployments/attack-log.json`. |
| `npm run mirror` | Mirrors the latest round of each feed to the Native lane through `OraqleNativeMirror`. |
| `npm run status` | Balances, PQC keys, windows and latest rounds. |

See [node/README.md](../node/README.md).

## Dashboard (`app/`)

A static Vite + React site that reads the chain over JSON-RPC (`eth_call` and paginated `eth_getLogs`).

- **Feeds** shows the round history with signer bitmaps.
- **Round Inspector** fetches a round's `transmit` transaction, rebuilds each 137-byte message, reads each
  reporter's key from `pqcKeyStatus` and re-runs ML-DSA-87 verification **in the browser**. A tamper toggle
  flips one bit to show that verification then fails.
- **Q-Day Lab** puts the twins side by side and replays the attack log step by step.
- **Reporters** and **Vault** show keys, council, positions and liquidations.

See [app/README.md](../app/README.md).

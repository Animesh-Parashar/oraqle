# Oraqle

**Price feeds a quantum computer can't forge.**

[Demo video](https://www.youtube.com/watch?v=Ic7GZFW5uZA) · [Live dashboard](https://animesh-parashar.github.io/oraqle/)

Oracles are the weakest link in DeFi. Today's oracles are secured by ECDSA keys, and on Q-Day a quantum
computer recovers those keys from public data. Whoever holds them can sign any price, and every lending
market, stablecoin and perp that reads that price follows it.

Oraqle is a k-of-n price oracle for QoreChain in which every observation is signed with **ML-DSA-87** (FIPS 204)
and verified on chain by QoreChain's `pqcVerify` precompile. Reporter keys come live from QoreChain's PQC key
registry. Governance is a post-quantum council with **no classical owner**.

To show the difference, Oraqle ships with an identical **classic twin** secured by ECDSA, and both feed a CDP
stablecoin vault. On Q-Day the attacker drains the classic twin, while every attempt against Oraqle reverts.
This drill was run live on QoreChain's testnet.

## Q-Day drill on qorechain-diana

The attacker holds all five reporters' secp256k1 private keys, as a quantum computer would
([LEAKED_KEYS.md](docs/LEAKED_KEYS.md)). Every step below is a real transaction on chain 9800.

| | Target | Attack | Result |
|---|---|---|---|
| A1 | Classic | Forge ETH/USD = $10,000,000 with the 5 leaked ECDSA keys | ✅ accepted ([tx](https://explore.qore.network/tx/0x2170919318484f8051ac308bbb39a883d63f44dc58f2f7517712aea18ead7326)) |
| A2 | Classic | Deposit 0.01 fETH and mint 66,666 qUSD-classic against it | ✅ accepted ([tx](https://explore.qore.network/tx/0xb8352e461e5101451de21d25c694b64fadcd963437a0764b7b0f767b8ccd7990)) |
| A3 | Classic | Forge ETH/USD = $1 | ✅ accepted ([tx](https://explore.qore.network/tx/0xe720ece75e24b6a09927f7b5ba07162dc05f72ad9cf9fd6a68723a93591e2a28)) |
| A4 | Classic | Liquidate honest Alice at the fake price | ✅ accepted ([tx](https://explore.qore.network/tx/0x2f31c86f3d8a4bae5e05cec3c062eed072c7528b9dfcc1885560746b9ff90362)) |
| B1 | Oraqle | ETH = $1 signed with the same 5 leaked ECDSA keys | ❌ `BadSignature` ([tx](https://explore.qore.network/tx/0x9e89965a50e540c55138c4a93cdd5b79e815920a4d94ce5291565de7029223f0)) |
| B2 | Oraqle | ETH = $1 with genuine ML-DSA-87 signatures from the attacker's own key | ❌ `BadSignature` ([tx](https://explore.qore.network/tx/0x435ec75132d4f5919e3af6bd80c1819c5f63a5fcaae88c060b00a8e40ccf68e9)) |
| B3 | Oraqle | ETH = $1 with random 4,627-byte signatures | ❌ `BadSignature` ([tx](https://explore.qore.network/tx/0x99e0b2d38ae7a19581e584d0ab0c2d1fc53a3592d4c294308ddcc6c0acc5d726)) |
| B4a | Oraqle | Replay a real round's signatures as the next round | ❌ `BadSignature` ([tx](https://explore.qore.network/tx/0xdcec280abfa2fcbe5e96ea7e94202688e2d118376f4777140e180f18d225d01d)) |
| B4b | Oraqle | Replay a real round's signatures on the other feed | ❌ `BadSignature` ([tx](https://explore.qore.network/tx/0x6af27748c618c9ad40a34504f94171fcc63ec055c5afe202c8d682a7fefee062)) |
| B5 | Oraqle | Liquidate Alice on the Oraqle vault | ❌ `PositionHealthy` ([tx](https://explore.qore.network/tx/0xa69b89b7d57cd81030bb976f72f8be7aac19c6483e935302cd928b03b719b264)) |

The full log is in [`contracts/deployments/attack-log.json`](contracts/deployments/attack-log.json). (The explorer
needs to be switched to testnet.)

## How it works

1. Five reporters each take the median of three of seven exchanges and sign the price with ML-DSA-87. The signed
   message binds the chain, contract, feed, round, price and time.
2. A permissionless transmitter collects at least 3 signed observations and calls `transmit`.
3. `OraqleAggregator` reads each reporter's key from `pqcKeyStatus`. It accepts the key only if it is
   registered, is ML-DSA-87 and has proof of possession. It then verifies every signature with `pqcVerify`
   and stores the median. A move of more than 10 % needs 4 signers.
4. Any change to reporters, thresholds or feeds needs ML-DSA-87 signatures from 2 of the 3 council members.
   Nobody else can make one, not even the deployer.

**Check it yourself:** `cd node && npm install && npm run verify-round -- ETH/USD` re-verifies the latest round's
ML-DSA-87 signatures against the on-chain keys. It needs only the public RPC.

**Audit:** two-stage QCAI audit; findings and responses in [docs/AUDIT.md](docs/AUDIT.md), reports in [docs/audit/](docs/audit/).

More detail: [Architecture](docs/ARCHITECTURE.md) · [Threat model](docs/THREAT_MODEL.md) · [Decisions](docs/DECISIONS.md) ·
[Contracts](contracts/README.md) · [Node](node/README.md) · [Dashboard](app/README.md)

### QoreChain features used

- **`pqcVerify` precompile (0x…0a01):** on-chain ML-DSA-87 verification of every observation and council signature.
- **`pqcKeyStatus` precompile (0x…0a02):** reporter and council keys are read live from the registry, so key
  rotation or revocation takes effect immediately.
- **PQC key registration with proof of possession:** all 13 demo accounts.
- **Hybrid ML-DSA-87 + secp256k1 native transactions:** setup, funding, key registration, windows and the fETH conversion.
- **EVM windows, including scoped ones:** the transmitter can only call the two oracle contracts.
- **Testnet fETH:** vault collateral, moved from a bank coin to an ERC-20 with `MsgConvertCoin`.
- **CrossVM bridge (0x…0901):** `OraqleNativeMirror` writes rounds into the allowlisted `qday-receipts` CosmWasm
  contract in the same transaction. Live examples: ETH/USD round 2 ([tx](https://explore.qore.network/tx/0xaa4e74a1869e8d47bed838acd7c1f97ca78e708e0b521dc7126fc091b2caf39b)),
  where the Native contract replied with record 6, and BTC/USD round 2 ([tx](https://explore.qore.network/tx/0x4d30c366552ad1078ab4d787ed0569340ddf43999ddce231c4ac988a2e6553c7)), record 7.

## Deployment (qorechain-diana, chain 9800)

| Contract | Address |
|---|---|
| OraqleAggregator | `0xd8a2301ecb78fF4A70292bE612A853B94cd64714` |
| ClassicAggregator (vulnerable twin) | `0xE677Ebd8408D0Be347A7fd1bbea2dc1DC7a62685` |
| QVault (Oraqle) / qUSD | `0xD6A37fD0C54f8d16F12cF93728F5971504a70ffd` / `0x0e519510c9080b43924f50676384FcD58E993F31` |
| QVault (classic) / qUSD-classic | `0x590361028087C8430b70f299DCE0cd3d7059FAeB` / `0x0E2223Db9AF3E9C112e46A3109a2912945D1323A` |
| OraqleNativeMirror | `0xBBCf005F470E110587a564E4E99D83A54C37D777` |

Feeds: ETH/USD and BTC/USD, 8 decimals. A scheduled GitHub Actions job ([`keeper.yml`](.github/workflows/keeper.yml)) runs the five reporters and posts fresh rounds. It is scheduled every two hours, but GitHub runs schedules on a best-effort basis, so the gap between rounds can be several hours. Reporters: 5, threshold 3, super-threshold 4. Council: 3, threshold 2.

| Account | qor1 | 0x |
|---|---|---|
| Deployer | `qor19t77kc066zsn7w46yujywlt0xutjd2wygnppmd` | `0x2afdEB61fAD0A13f3aBa2724477D6f371726a9C4` |
| Transmitter | `qor1ly0tuhj9t96yv47edaajtpjys9eja8384ujgm3` | `0xF91ebE5e4559744657D96F7b25864481732E9E27` |

All addresses, including the reporters and the council, are in
[`contracts/deployments/diana.json`](contracts/deployments/diana.json).

## Run it

Requirements: Node 20+.

```sh
# contracts: build and run 89 tests (real ML-DSA-87 signatures, mocked precompiles)
cd contracts && npm install && npm test

# dashboard: reads the live deployment on diana
cd app && npm install && npm run dev          # http://localhost:5173  (?demo=1 for offline demo data)

# node: reporters, transmitter, governance, attack drill (needs a funded mnemonic in node/.env)
cd node && npm install && cp .env.example .env && npm test
```

The bring-up sequence for a fresh deployment is in [node/README.md](node/README.md#bring-up-on-qorechain-diana).

## Repository

```
contracts/   Solidity (Hardhat): aggregators, vault, qUSD, CrossVM mirror, tests, deployments
node/        TypeScript: reporters, transmitter, governance, setup and attack scripts
app/         Static dashboard (Vite + React + viem), in-browser ML-DSA-87 verification
docs/        Architecture, threat model, the leaked-key assumption
```

## Built with

- [`@qorechain/sdk`](https://www.npmjs.com/package/@qorechain/sdk): accounts, hybrid signing, PQC key registration, EVM windows
- [`@qorechain/pqc`](https://www.npmjs.com/package/@qorechain/pqc): ML-DSA-87 in Node and in the browser
- [`@qorechain/evm`](https://www.npmjs.com/package/@qorechain/evm): EVM window cost estimates
- The EVM window recipe from QoreChain's [Build Before Q-Day workshop 2](https://github.com/qorechain/build-before-qday/blob/main/workshop-2/01-qday-vault/scripts/window.ts) (Apache-2.0)
- Hardhat, viem, Vite and React

How AI was used to build Oraqle: [AI_USAGE.md](AI_USAGE.md).

## Licence

[Apache-2.0](LICENSE)

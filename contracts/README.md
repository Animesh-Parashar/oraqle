# Oraqle contracts

Solidity side of **Oraqle: price feeds a quantum computer can't forge**. A k-of-n price oracle
whose observations are signed with **ML-DSA-87** and verified on chain by QoreChain's `pqcVerify`
precompile. Reporter and council keys come live from the chain's PQ key registry
(`pqcKeyStatus`). Governance has **no classical owner**. The repo also has a deliberately classical
twin (ECDSA) and a CDP stablecoin vault (qUSD), so you can watch what happens on Q-Day.

Hardhat 2 + ethers v6 + TypeScript. Solidity 0.8.28 (`^0.8.24`), optimizer 200 runs, `viaIR`, EVM `cancun`
(the tests run under `prague`, the newest fork active on QoreChain). Apache-2.0.

## Contracts (`src/`)

| Contract | What it does |
|---|---|
| `AggregatorBase.sol` | Shared k-of-n logic: round sequencing, strictly increasing reporter indexes, freshness, median, circuit breaker, storage and views. Both twins inherit it, so they run **identical rules**. The only difference is `_verifyObservation`. |
| `OraqleAggregator.sol` | The PQ oracle. ML-DSA-87 observations go through `pqcVerify` (0x…0a01). Keys come from `pqcKeyStatus` (0x…0a02). Governance is a PQ council (`executeGovernance`, k-of-n ML-DSA-87 signatures, `govNonce`). |
| `ClassicAggregator.sol` | The vulnerable twin: secp256k1 `ecrecover` (EIP-191, low-s), with a classical `owner`. It exists only for the demo. |
| `QVault.sol` / `QUSD.sol` | Single-collateral CDP: MCR 150 %, LT 120 %, 10 % liquidation bonus, `maxStale` price check, CEI plus a lock, return-checked token transfers. It has no admin. Each vault deploys its own QUSD, and that vault is the only minter. |
| `OraqleNativeMirror.sol` | Writes the latest round into the allowlisted `qday-receipts` CosmWasm contract through the CrossVM bridge (0x…0901), atomically. |
| `lib/QorePQC.sol` | Fail-closed precompile helpers. They use low-level `staticcall` and check the return length (an inactive precompile returns **empty data**, so it reverts `PrecompileUnavailable`). The key check is `registered && algorithmId == 1 && possessionProven && len == 2592`. |
| `test/*.sol` | Test and local mocks only (`MockPqcVerify`, `MockPqcKeyStatus`, `MockCrossVmBridge`, `MockERC20`, `GasProbe`). |

### Signed messages (byte-exact, use the views)

```
observation = abi.encodePacked("ORAQLE:obs:v1", uint256 chainid, address aggregator, bytes32 feedId,
                               uint64 roundId, int192 price, uint64 observedAt)            // 137 bytes
governance  = abi.encodePacked("ORAQLE:gov:v1", uint256 chainid, address aggregator, uint256 govNonce,
                               keccak256(abi.encode(uint8 actionType, bytes params)))       // 129 bytes
classic     = EIP-191( keccak256(abi.encodePacked("CLASSIC:obs:v1", chainid, aggregator, feedId,
                               roundId, price, observedAt)) )
```
Views: `observationMessage(feedId, roundId, price, observedAt)`, `governanceMessage(nonce, actionType, params)`,
`actionHash(actionType, params)`, `ClassicAggregator.observationDigest(...)`. Feed ids are `keccak256("ETH/USD")`
and `keccak256("BTC/USD")`. Prices are int192 with 8 decimals.

Governance actions and their `params` encodings: 1 `ADD_REPORTER(address)`, 2 `REMOVE_REPORTER(address)` (swap-and-pop, emits
`ReporterIndexChanged`), 3 `SET_THRESHOLDS(uint8,uint8)`, 4 `SET_FEED(bytes32,(bool,uint32,uint32,uint16))`,
5 `PAUSE(bool)`, 6 `SET_COUNCIL(address[],uint8)`.

## PQ security design

- **Domain separation.** Each message carries a versioned tag (never the reserved `qorechain-` prefix), `block.chainid`, the contract
  address, the feed, the round and the price/time. Governance messages carry the nonce and the action hash. Tests show that a
  *real* ML-DSA-87 signature for another feed, round, chain, contract or tag is rejected.
- **Replay protection.** `roundId` must equal `latest + 1`, and every observation commits to it. `govNonce` is consumed before
  the action is applied.
- **No duplicate signers.** Reporter and council indexes must be strictly increasing.
- **Key trust.** A key counts only if `possessionProven` is true (registration without proof of possession could reuse someone
  else's key), `algorithmId == 1`, the pubkey is 2592 bytes and the signature is 4627 bytes. Keys are read live on every use,
  so on-chain rotation or revocation takes effect immediately.
- **Fail closed.** An inactive precompile (empty return), a short return or a reverting precompile all revert the call.
- **No classical owner on Oraqle.** The constructor is the only non-PQ step (bootstrapping). It sets reporters, thresholds,
  council and feeds, and leaves the deployer with **no** privilege. Every later change needs `councilThreshold` (a strict
  majority) ML-DSA-87 council signatures. Governance still works while the oracle is paused.
- **Invariants.** `1 ≤ threshold ≤ superThreshold ≤ #reporters ≤ 16`, and the council threshold is a strict majority of 16 or fewer members.
  A jump larger than `maxJumpBps` from the previous round needs `superThreshold` signers.

Verified live on **qorechain-diana** (read-only `eth_call`, `npm run check:precompile`): a 137-byte Oraqle-shaped message
signed with `@qorechain/pqc` returns `true` from `pqcVerify`. A 1-bit change to the message or the signature returns `false`. So
the precompile verifies raw bytes with an empty context, the same way the contracts use it.

## Build, test, export

```sh
npm install
npm run build          # hardhat compile (+ typechain)
npm test               # 82 tests
npm run test:gas       # gas table -> gas-report.json
npm run export-abi     # abi/<Contract>.json for node/ and app/
```

### How the tests use real ML-DSA-87

Hardhat has no ML-DSA precompile. `test/helpers.ts` installs `MockPqcKeyStatus` at 0x…0a02 and `MockPqcVerify` at 0x…0a01
with `hardhat_setCode`. The verify mock returns `true` **only** for `(pubkey, sig, msg)` tuples that the harness approved
after running **real** `mldsa87.verify` from `@qorechain/pqc`. Before each `transmit` or `executeGovernance` call, the harness
reads the exact message bytes **from the contract** (`observationMessage` / `governanceMessage`) and the signer's key **from the
registry mock**, verifies them in JS and approves only the tuples that pass. Every accepted signature in the suite is a real
4627-byte ML-DSA-87 signature over the contract-produced bytes. Keys are deterministic (`keygen(seed)`), so tests are fast.

Coverage includes:
- odd and even medians, threshold, duplicate and unsorted indexes, unknown reporter
- unregistered, unproven, wrong-algorithm and wrong-length keys, plus key rotation
- wrong, replayed and skipped rounds; stale and future observations; non-positive prices
- forged, short and other-key signatures, tampered fields, and the other-feed/round/chain/contract/tag replays
- circuit breaker in both directions
- inactive, short-return and reverting precompiles
- every governance action, plus replay, insufficient signatures, duplicate members, payload swap, non-member, unproven member, cross-contract and future nonce
- vault mint/withdraw/repay/MCR/stale/liquidation/cap and token return values
- CrossVM mirror, including the inactive bridge
- **the Q-Day scenario** (`test/QDay.test.ts`). With the reporters' leaked secp256k1 keys, the attacker forges ETH = $10M on the classic twin and mints about 6.67M unbacked qUSD-classic against 1 fETH. He then forges ETH = $1 and liquidates honest Alice for all 10 fETH. The same attacker against Oraqle tries ECDSA signatures, garbage signatures, ML-DSA signatures from his own keys, replayed round-1 signatures, BTC/USD signatures and chain-9800 signatures. Every attempt reverts with `BadSignature`, the price stays at $3000 and Alice is untouched.

## Gas (`test/Gas.test.ts`, `gas-report.json`)

ML-DSA-87 signatures are about 4.6 KB of incompressible calldata, so under Prague (EIP-7623 calldata floor) **calldata
dominates**. The estimate replaces the mock costs with the documented precompile prices (`pqcVerify` 25,000 + 8/byte ≈ 85.7k,
`pqcKeyStatus` 2,500).

| tx | calldata | hardhat gasUsed | exec gas w/ real precompiles | EIP-7623 floor | **est. on-chain** |
|---|---|---|---|---|---|
| transmit, 3 obs | 14,628 B | 582,060 | 360,106 | 582,060 | **≈ 606k** |
| transmit, 4 obs | 19,460 B | 769,280 | 436,541 | 769,280 | **≈ 769k** |
| transmit, 5 obs | 24,292 B | 956,260 | 527,175 | 956,260 | **≈ 956k** |
| executeGovernance, 2 sigs | 9,764 B | 395,450 | n/a | 395,450 | ≈ 400k |

The figures move by a few hundred gas between runs, because zero bytes in the signatures are cheaper calldata. **Measured on diana:** a 5-observation `transmit` used 968,783 gas ([tx](https://explore.qore.network/tx/0x55262197eb40531a57865269e223bf2824b931fc1196b18750d6c04e0a114c14)), within about 1 % of the estimate.

At 150 gwei (0.15 uqor/gas), a 5-observation round costs about 0.14 QOR, far below the 30M per-transaction gas cap.
Two choices keep execution lean. First, keys are not stored on chain: they are read from the registry. Second, the free-memory
pointer is rewound after each signature check, so the ~10 KB of scratch memory per observation does not grow quadratically.
On diana, `eth_estimateGas` for a bare `pqcVerify` call returned 313,960 gas, which is consistent with the calldata floor.

## Deploy

```sh
cp .env.example .env      # DEPLOYER_PRIVATE_KEY, ORAQLE_MNEMONIC or REPORTERS/COUNCIL, ...
DRY_RUN=1 npx hardhat run scripts/deploy.ts --network diana   # preflight: PQ key status of every reporter/council member
npm run deploy:diana                                          # deploys + writes deployments/diana.json
```
Defaults: threshold 3/5, super 4, council 2/3. Feeds ETH/USD and BTC/USD use `maxObservationAge` 300, `heartbeat` 600 and `maxJumpBps` 1000.
Both vaults (Oraqle and classic) use ETH/USD with fETH `0x02292293c13880a26242690eb70a0e42B8E91c28` (18 dec) as collateral, with `maxStale` 3600.
The mirror targets the allowlisted `qday-receipts` contract. Reporters are HD indexes 2–6 and council members 7–9 of
`ORAQLE_MNEMONIC` (`m/44'/60'/0'/0/i`). Reporters and council members must have **registered and proven** ML-DSA-87 keys before
they can sign. The deployer needs an unscoped EVM window (`npm run window -- --role deployer --targets none` in `node/`).

**Local dry run:** run `npx hardhat node`, then `npm run deploy:localhost`. You can also run `npx hardhat run scripts/deploy.ts`
in process. This deploys a `MockERC20` fETH faucet and installs the precompile mocks, then writes `deployments/localhost.json`. The mocks
are **insecure by design**: `MockPqcVerify.acceptAll = true` and the keys are placeholders. The script refuses to install them on any
chain id other than 31337.

`deployments/<network>.json` schema: `{ network, chainId, deployer, contracts: { oraqleAggregator, classicAggregator, vault,
classicVault, nativeMirror, qusd, classicQusd, collateral: {address, txHash?, block?} }, feeds: {"ETH/USD": id, "BTC/USD": id},
feedConfig, params, reporters[], council[], precompiles, localInsecureMocks }`.

## Design notes

- `QVault`'s constructor is `(oracle, feedId, collateral, collateralDecimals, maxStale, qusdName, qusdSymbol)`. The vault deploys
  its own `QUSD`, which makes the immutable `vault` minter trivially correct without predicting addresses. Read it with `vault.qusd()`.
- The latest round is stored as `latestRoundId[feedId]` pointing into the history mapping, not as a duplicate struct. This saves about 40k gas per
  round. `latestRound` and `latestRoundData` read through it.
- `ClassicAggregator.transmit` takes the same `Observation` struct as Oraqle; its `signature` field holds a 65-byte ECDSA signature.
- `GovernanceExecuted(nonce, …)` emits the nonce that was **consumed**. The stored `govNonce` is then `nonce + 1`.
- The signature length (4627) is checked before calling the precompile, and the council threshold must be a strict majority.

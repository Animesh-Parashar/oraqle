# Audit

Oraqle's contracts went through QoreChain's AI contract auditor (QCAI) in two stages, as the Post-Quantum dApp
track asks.

| Stage | Date | Setting | Score | Findings | Report |
|---|---|---|---|---|---|
| 1 | 2026-11-27 | Ethereum (EVM/Solidity) | 85/100, risk MEDIUM | 1 high, 2 medium, 1 low, 1 info | [PDF](audit/2026-11-27-stage1-qcai.pdf) |
| 2 | 2026-11-28 | Ethereum (EVM/Solidity) | 85/100, risk HIGH | 1 high, 2 medium, 1 low, 1 info | [PDF](audit/2026-11-28-stage2-qcai.pdf) |

**What was audited:** [`audit/Oraqle_flat.sol`](audit/Oraqle_flat.sol), every production contract flattened into one file:
- `AggregatorBase`
- `OraqleAggregator`
- `QorePQC`
- `OraqleNativeMirror`
- `QVault`
- `QUSD`
- their interfaces

`ClassicAggregator` was left out on purpose: it is the deliberately vulnerable ECDSA twin used in the Q-Day drill.
The QCAI quantum readiness rating shows "not scored" for EVM settings, which is expected.

## Stage 1 findings and what we did

None of the five findings needed a contract change. Each one is answered with a regression test in
[`contracts/test/Audit.test.ts`](../contracts/test/Audit.test.ts) or with existing tests, so the answer can be checked.

| # | Severity | Finding | Response | Test |
|---|---|---|---|---|
| 1 | HIGH | Missing access control on critical governance functions (`executeGovernance`) | **False positive, by design.** Submission is permissionless on purpose: authority comes from `councilThreshold` ML-DSA-87 council signatures over a message bound to the chain, the contract, `govNonce` and the action hash, not from `msg.sender`. Gating the sender would add a classical key to governance, which is exactly what Oraqle avoids. | `Audit.test.ts`: "any account may submit, but only council ML-DSA-87 signatures authorise the action"; "the same account cannot act on its own: its own proven ML-DSA-87 key does not count". Plus 9 existing attack tests in `Governance.test.ts` (replay, insufficient signatures, duplicate signer, unknown member, payload swap, non-member, unproven member, cross-contract, future nonce). |
| 2 | MEDIUM | Potential overflow in the circuit-breaker calculation (`diff * BPS / prev`) | **False positive.** Prices are positive `int192`, so `diff < 2^192` and `diff * 10_000 < 2^206`, far below `2^256`. `prev > 0` is guaranteed because non-positive prices are rejected, so there is no division by zero. Solidity 0.8 checked arithmetic would revert rather than wrap in any case. | `Audit.test.ts`: "handles the largest possible int192 price falling to the smallest unit without overflow"; "handles the smallest price jumping to the largest int192 without overflow". Both extremes give `JumpNeedsSupermajority`, never a panic. |
| 3 | MEDIUM | Unchecked return values from precompiles (`QorePQC`) | **False positive.** Both precompile calls check the call result (`PrecompileCallFailed`), check the minimum return length, so an inactive precompile's empty answer reverts `PrecompileUnavailable`, and ABI-decode the answer, which reverts unless the bool word is exactly 0 or 1. The key check also requires `registered`, `algorithmId == 1`, `possessionProven` and a 2,592-byte key. | `OraqleAggregator.test.ts` "precompile availability (fail closed)": empty `pqcVerify` answer, empty `pqcKeyStatus` answer, short answer, reverting precompile. Key checks: unregistered, unproven, wrong algorithm, wrong length, key rotation. |
| 4 | LOW | Unbounded loop in reporter removal | **Acknowledged; bounded by design.** The reporter set is capped at `MAX_REPORTERS = 16` (`TooManyReporters`), so the linear search runs at most 16 iterations, and removal is reachable only through council governance. | `Audit.test.ts`: "the reporter set is capped at 16, and removing the last of 16 stays cheap" (a 17th reporter is refused; worst-case removal stays under 1M gas, including two ML-DSA-87 verifications). |
| 5 | INFO | Potential front-running of `transmit` | **Acknowledged.** Front-running a transmission with the same observations finalizes the same round with the same price; the front-runner only pays the gas. The real residual risk is subset selection by a hostile transmitter, which is documented with its bound and planned fix in [THREAT_MODEL.md](THREAT_MODEL.md#transmitter-subset-selection). | `Audit.test.ts`: "whoever submits first, the round is the same; a second submission of the round reverts". |

## Stage 2

Stage 2 ran on the same source after we worked through stage 1. Stage 1 needed no contract change (every finding
was answered with a regression test or a design explanation), so the contracts were identical and stage 2 reported
the same five findings with the same score. The responses above still apply. Two wording differences:

- The risk label moved from MEDIUM to HIGH at the same 85/100 score, with the same findings. We read this as
  variation in the AI reviewer, not a change in the code.
- Finding #4 is now worded as an unbounded loop in **council** replacement (`_setCouncil`). The council is capped at
  `MAX_COUNCIL = 16` (`InvalidCouncil`), so those loops are bounded too. Regression test: `Audit.test.ts`, "the
  council is capped at 16, so SET_COUNCIL's loops are bounded".
- Finding #3 now also suggests "fallback mechanisms" for the precompiles. We deliberately have none: a fallback
  that accepts a signature when `pqcVerify` is unavailable would be exactly the failure the fail-closed design
  prevents.

## Where the post-quantum checks happen

| Call | Where | What it protects | Tests |
|---|---|---|---|
| `pqcKeyStatus` (0x…0a02) | `QorePQC._requireProvenKey`, called for every observation in `OraqleAggregator._verifyObservation` and every council signature in `executeGovernance` | Only keys registered in QoreChain's PQC registry **with proof of possession**, algorithm 1 (ML-DSA-87) and 2,592 bytes count. Keys are read live, never stored, so rotation and revocation apply immediately. | rejects a reporter whose key is not registered / registered without proof of possession / with algorithmId ≠ 1 / with the wrong length; follows on-chain key rotation; a council member with an unproven key is rejected |
| `pqcVerify` (0x…0a01) | `QorePQC._pqcVerify`, same two call sites | Every observation and every council approval is a valid ML-DSA-87 signature over the exact domain-separated bytes (`observationMessage` / `governanceMessage`). | rejects random bytes of the right length; a 65-byte ECDSA signature; another reporter's real signature; real signatures made for another feed, round, chain, contract or domain tag; replayed governance approvals; payload swaps |
| Both, fail closed | `QorePQC` | A chain or address where the precompile is not active can never be mistaken for "valid" or "registered". | inactive (empty answer), short answer, reverting precompile |

The tests use real ML-DSA-87 signatures from `@qorechain/pqc`. The precompile mocks approve only (key, signature,
message) tuples that pass real ML-DSA-87 verification off chain (see [contracts/README.md](../contracts/README.md#how-the-tests-use-real-ml-dsa-87)).
On qorechain-diana, the same checks ran live: every attack in the Q-Day drill reverted on chain. See the
[README](../README.md#q-day-drill-on-qorechain-diana).

Run the tests with `cd contracts && npm test` (89 tests).

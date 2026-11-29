# Threat model

Oraqle is a k-of-n price oracle whose reporters sign with **ML-DSA-87** (FIPS 204). QoreChain's `pqcVerify`
precompile verifies those signatures on chain. This document covers what Oraqle defends against, what it
deliberately does not, and the known limits of the current design.

Deployment on qorechain-diana: 5 reporters, threshold 3, super-threshold 4, a council of 3 with threshold 2.
Feeds are ETH/USD and BTC/USD.

## Assets

1. **The price.** Consumers (here, the qUSD vault) trust `latestRoundData` to mint, withdraw and liquidate.
2. **The reporter set and parameters.** Whoever controls these controls the price.
3. **Liveness.** A stale feed freezes consumers, because the vault rejects prices older than `maxStale`.

## Adversaries

| Adversary | Capability |
|---|---|
| **Q-Day attacker** | Has a cryptographically relevant quantum computer and recovers every secp256k1 (and other elliptic-curve) private key from its public key. See [LEAKED_KEYS.md](LEAKED_KEYS.md). |
| **Outsider** | Can read the chain, replay any transaction or signature, and send arbitrary transactions. |
| **Malicious transmitter** | Anyone: `transmit` is permissionless. It sees the reporters' signed observations before submitting them. |
| **Corrupt reporters** | Fewer than `threshold` reporters collude or misreport (see the limit on transmitter subset selection below). |
| **Corrupt council members** | Fewer than `councilThreshold` members collude. |

## What Oraqle defends against

### Forged prices after Q-Day
Every observation needs an ML-DSA-87 signature, checked by `pqcVerify`, from the reporter's key as recorded
in QoreChain's PQC key registry (`pqcKeyStatus`). An attacker holding all five reporters' secp256k1 keys
cannot produce one. The live drill demonstrates this: on the classic twin the attacker forged prices and
liquidated an honest user, while every equivalent attempt on Oraqle reverted with `BadSignature`.

Keys only count if they are registered **with proof of possession**, use algorithm 1 (ML-DSA-87) and are
2,592 bytes long. Without the possession check, someone could register another party's public key as their
own. Keys are read live on every round, so rotating or revoking a key in the registry takes effect at once.

### Replay
Each signed message is domain-separated:

```
"ORAQLE:obs:v1" ‖ chainid ‖ aggregator address ‖ feedId ‖ roundId ‖ price ‖ observedAt
```

A valid signature works for exactly one round, of one feed, on one contract, on one chain. The drill's B4a
and B4b steps replay a real round's signatures as the next round and on the other feed; both revert. The
contract tests also cover other-chain, other-contract and other-tag replays.

### Duplicate or unknown signers
Reporter indexes must be strictly increasing and in range, so one reporter cannot be counted twice.

### Stale, future and absurd observations
- An observation must be no older than `maxObservationAge` (300 s) and no more than 30 s in the future.
- Prices must be positive.
- A move of more than `maxJumpBps` (10 %) from the previous round needs `superThreshold` (4 of 5)
  observations instead of 3. Three colluding reporters cannot cause a large jump on their own.

### Takeover through governance
Oraqle has **no owner**. Every change to the reporter set, thresholds, feeds, pause state or the council itself
needs ML-DSA-87 signatures from a strict majority of the council, over a message bound to the chain, the
contract, a nonce and the action. The nonce is consumed before the action runs. There is no classical
key anywhere in the governance path, so Q-Day gives an attacker no admin. On diana, a single-signature
attempt was rejected and a 2-of-3 pause and unpause both executed. Governance still works while the oracle
is paused, so the council can always unpause.

The classic twin keeps a classical `owner`, as most deployed oracles do. After Q-Day, that owner key is one
more thing to steal.

### A missing or broken precompile
The precompile helpers fail closed. An inactive precompile returns empty data, which is treated as an
error, as are a short return and a revert. A chain without `pqcVerify` cannot silently accept everything.

### Reporter equivocation
Each reporter persists every (aggregator, feed, round) it signs before releasing the signature, and returns
the stored observation if asked again. A reporter re-signs a round only after its previous observation has
expired on chain. This stops a transmitter from collecting two different prices from the same reporter for
the same round.

## Known limits

### Transmitter subset selection
`transmit` needs at least `threshold` observations, and the transmitter chooses which ones to include.

- **A malicious transmitter alone** can submit the three honest observations that give the highest (or lowest)
  median. The result stays inside the range of honest prices, which is small in practice, because each
  reporter already takes the median of three exchanges.
- **A malicious transmitter colluding with two corrupt reporters** can submit those two plus one honest
  observation. The median is then a corrupt price. The circuit breaker limits this to a 10 % move per round,
  because larger moves need four observations, but repeated rounds could walk the price further.
  In this design, two corrupt reporters are therefore enough when the transmitter is also hostile, not three.

Fixes for a future version: require every observation the reporters produced for a round (for example, a
signed commitment to the full set), or move the median to the reporters themselves, so that the transmitter
only relays an aggregate they all signed.

### The constructor is the only non-PQ step
Deployment is an ordinary EVM transaction from the deployer (inside a hybrid-signed EVM window). The
constructor sets the reporters, thresholds, council and feeds and gives the deployer **no** privileges
afterwards. Anyone can check the initial configuration against the deployment transaction and
`contracts/deployments/diana.json`. After that, only the PQ council can change anything.

### Price sources
Reporters read public prices from seven centralized exchanges (Binance, Coinbase, Kraken, OKX, Bybit,
Bitstamp, Gemini). Three use USDT pairs as a stand-in for USD. If several exchanges report a wrong
price at once, the oracle reports it faithfully. Post-quantum signatures prove *who* reported a price,
not that the price is right.

### Signature size and cost
An ML-DSA-87 signature is 4,627 bytes, compared with 65 bytes for ECDSA. A five-observation round is about 24 KB
of calldata and roughly 956k gas, dominated by the EIP-7623 calldata floor (about 0.14 QOR at 150 gwei). This
is affordable for a heartbeat of about 55 minutes plus deviation updates. It would be expensive for
high-frequency feeds.

### Liveness
A single transmitter runs in this deployment. Because `transmit` is permissionless, anyone holding the
signed observations can take over. The vault rejects prices older than one hour (`maxStale` 3600 s) rather
than using a stale one.

## A QoreChain-specific finding: ecrecover needs consent

From QoreChain v3.2.8, `ecrecover` on a signature from an account **that has a PQC key registered** only
succeeds while that account's own EVM window admits the contract doing the verification. Our reporters
register PQC keys (Oraqle needs them), so the classic twin could only accept their ECDSA signatures while
each reporter kept a standing "consent" window open that names the `ClassicAggregator`.

This is QoreChain protecting its own users. Once an account migrates to PQC, its classical signatures stop
being usable by contracts that the account has not approved. A classical-signature oracle on QoreChain therefore needs
these consent windows to be kept open. Oraqle needs none, because `pqcVerify` checks ML-DSA-87 directly. In the
drill, the attacker could forge the classic twin only *because* the consent windows were open; we kept them
open to show what a classical oracle on any other chain would face.

## Out of scope

- Bugs in QoreChain itself (the precompiles, the key registry, consensus).
- Side-channel attacks on reporter machines, and the reporters' operational key security.
- Economic attacks on the qUSD vault that do not involve the price feed (it is a reference consumer, not a
  production stablecoin).

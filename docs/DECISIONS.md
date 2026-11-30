# Design decisions

Choices made while building Oraqle, with the alternatives we considered.

## 1. The leaked reporter keys are public

**Decision:** publish the five reporters' secp256k1 private keys in [LEAKED_KEYS.md](LEAKED_KEYS.md).

**Why:** the Q-Day claim should be checkable by anyone, not just by us. With the keys, anyone can forge prices on the
classic twin and watch the same keys fail against Oraqle. Publishing them costs nothing in security. QoreChain
derives the reporters' ML-DSA-87 keys from a separate secret, and accounts with a registered PQC key need hybrid
signatures, so the secp256k1 keys alone cannot sign for Oraqle or move the reporters' funds.

**Alternative:** list addresses only and derive the keys from a private mnemonic. That is safer-looking, but then
only we could re-run the attack.

## 2. Transmitter subset selection is a documented limit, not a contract change

**Decision:** keep the current rule (any `threshold` valid observations), and document in the
[threat model](THREAT_MODEL.md#transmitter-subset-selection) that a hostile transmitter working with two corrupt
reporters can choose the median, by at most 10 % per round.

**Why:** the honest fixes both need a contract change and a redeploy:

- requiring every observation that answered lets one offline reporter stall the feed;
- having reporters sign the aggregate adds a second messaging round.

Neither belonged in the last days before submission. The limit is bounded by the circuit breaker and stated
openly. Reporters signing the aggregate is the planned fix.

## 3. Thresholds stay at 3-of-5 reporters and a 2-of-3 council

**Decision:** threshold 3, super-threshold 4 (for moves larger than 10 %), council threshold 2 of 3.

**Why:** 3-of-5 tolerates two offline reporters and still needs a majority to set a price. The super-threshold
means a large jump needs four reporters. A 2-of-3 council is the smallest strict majority. All of these can be
changed later through PQ council governance without redeploying.

**Alternative:** 4-of-5. It is stronger against collusion, but two offline reporters would then stop the feed.

## 4. The classic twin is kept as a deliberately vulnerable comparison

Both aggregators inherit the same `AggregatorBase` rules and receive the same reporters' prices. The only
difference is the signature scheme, so the Q-Day drill isolates exactly one variable. After the drill, the
classic twin is left at its forged $1 price as a visible aftermath. The keeper only updates Oraqle.

## 5. A CDP vault as the consumer

An oracle on its own has nothing at stake. The qUSD vault (one per twin) makes a forged price cause concrete
damage: unbacked stablecoins and honest users liquidated. It also shows that Oraqle can be consumed through a
familiar `latestRoundData` interface. The vault is a reference consumer, not a production stablecoin.

## 6. No backend

The dashboard reads the chain directly and re-verifies signatures in the browser. `npm run verify-round` does
the same from a terminal. Judges and users have nothing of ours to trust except public chain data.

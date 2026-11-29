# Leaked reporter keys (the Q-Day assumption)

The Q-Day drill (`node/scripts/attack.ts`) assumes the worst: a cryptographically relevant quantum computer
has run Shor's algorithm on the reporters' public keys and recovered their **secp256k1** private keys. The
attacker in the drill holds all five.

| Reporter | HD index | EVM address | qor1 address |
|---|---|---|---|
| R0 | 2 | `0xF8145Fff2eAC74376e8DeA83Cd072b50486661fe` | `qor1lq29llew436rwm5da2pu6pet2pyxvc07e4apy7` |
| R1 | 3 | `0xA0f2E1F3861DA4b377ACb3F918eA8f86DdD1190C` | `qor15rewruuxrkjtxaavk0u33650smwazxgvvrvfmg` |
| R2 | 4 | `0xfe7a0ccd8eC2B10bb212180cBdEcd7904a2d3a1F` | `qor1leaqenvwc2cshvsjrqxtmmxhjp9z6wslr5tc6h` |
| R3 | 5 | `0x27B3cC2A1E66a3fa69CA6C2BdCd8305dBC613d65` | `qor1y7euc2s7v63l56w2ds4aekpstk7xz0t9q49zn7` |
| R4 | 6 | `0xCbed5beB2eF864A0159b8136988c1A9fcaB82ABa` | `qor1e0k4h6ewlpj2q9vmsymf3rq6nl9ts24652lqee` |

## Where the keys come from

The script looks for five `0x`-prefixed 32-byte hex keys in this file. If there are none, it derives the
same keys from the demo mnemonic in `node/.env` (HD path `m/44'/60'/0'/0/2..6`). Either way, the attacker
uses the reporters' real secp256k1 keys.

## What the keys give the attacker

- **Against the classic twin** (`ClassicAggregator`, ECDSA via `ecrecover`), they are enough to sign any
  price. In the live drill on qorechain-diana the attacker forged ETH/USD = $10,000,000, minted unbacked
  qUSD-classic, forged ETH/USD = $1 and liquidated an honest user. See the A1–A4 entries in
  [`contracts/deployments/attack-log.json`](../contracts/deployments/attack-log.json).
- **Against Oraqle**, they are worthless. Oraqle accepts only ML-DSA-87 signatures from keys registered (with
  proof of possession) in QoreChain's PQC key registry. Every attempt (B1–B5) reverted.

## What the keys do **not** give the attacker

- **The ML-DSA-87 keys.** The QoreChain SDK derives an account's PQC key from a separate secret (here, the
  mnemonic and the account address), not from the secp256k1 key. Knowing a reporter's secp256k1 key tells
  you nothing about its ML-DSA-87 key.
- **The reporters' accounts.** These accounts have registered PQC keys, so their native transactions need a
  hybrid (secp256k1 + ML-DSA-87) signature, and EVM transactions run only inside an EVM window that was itself
  opened with a hybrid signature. A secp256k1 key alone cannot move their funds or open a window.

These are testnet accounts. Never reuse their keys anywhere.

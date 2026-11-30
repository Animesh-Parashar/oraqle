# AI usage

Oraqle was built AI-assisted. Animesh Parashar directed the project and made the decisions; an AI coding
agent (Claude Code) did the implementation.

## Workflow

The human set the idea, scope and design decisions; the agent implemented them; the human reviewed each
result and ran it live before accepting it.

## Human

- Chose the idea and the Post-Quantum dApp category, and set the scope.
- Made the design decisions recorded in [docs/DECISIONS.md](docs/DECISIONS.md): publishing the leaked
  reporter keys, the 3-of-5 reporter and 2-of-3 council thresholds, treating transmitter subset selection
  as a documented limit, and the vault as a reference consumer of the oracle.
- Did every wallet and account action: funding, testnet tokens, GitHub repository and secrets.
- Ran the two-stage QCAI audit ([docs/AUDIT.md](docs/AUDIT.md)) and approved the responses.
- Reviewed and accepted the results: the on-chain runs, the dashboard and the demo video.

## AI

- Wrote the code: the Solidity contracts, the TypeScript reporters, transmitter and scripts, the dashboard,
  and the GitHub Actions workflows.
- Wrote the test suite and the documentation.
- Produced the demo video (narration, voiceover, screen recording, captions).

## Verification

AI output was checked by running it: 89 contract tests that use real ML-DSA-87 signatures, and live runs on
qorechain-diana. Those runs covered key registration, oracle rounds, council governance, the CrossVM mirror,
and the Q-Day drill, where 10 of 10 attempts behaved as expected (transactions linked in the
[README](README.md)). Anyone can re-check a round with `npm run verify-round`.

## Limits

- The AI never held wallet authority; every funded account and external action went through the human.
- The QCAI audit is an automated review and is not a substitute for a professional audit. Known limits are
  in [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md).

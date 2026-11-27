/**
 * Contract ABIs. Prefers the JSON exported by the contracts package
 * (`contracts/abi/<Name>.json`, either a bare ABI array or `{abi: [...]}`);
 * falls back to the hand-written fragments below.
 * `ABI_SOURCE` tells which one is in use.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseAbi, type Abi } from "viem";
import { REPO_DIR } from "./config.js";

const ABI_DIR = process.env.ORAQLE_ABI_DIR ?? resolve(REPO_DIR, "contracts/abi");

export const ORAQLE_ABI_HAND = parseAbi([
  "struct Observation { uint8 reporterIndex; int192 price; uint64 observedAt; bytes signature; }",
  "struct CouncilSig { uint8 memberIndex; bytes signature; }",
  "struct FeedConfig { bool enabled; uint32 maxObservationAge; uint32 heartbeat; uint16 maxJumpBps; }",
  "function transmit(bytes32 feedId, uint64 roundId, Observation[] obs)",
  "function executeGovernance(uint8 actionType, bytes params, CouncilSig[] sigs)",
  "function observationMessage(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt) view returns (bytes)",
  "function governanceMessage(uint256 nonce, uint8 actionType, bytes params) view returns (bytes)",
  "function actionHash(uint8 actionType, bytes params) pure returns (bytes32)",
  "function latestRound(bytes32 feedId) view returns (uint64 roundId, int256 price, uint64 updatedAt)",
  "function getRound(bytes32 feedId, uint64 roundId) view returns (uint64 roundId, int192 price, uint64 updatedAt, uint32 signerBitmap)",
  "function decimals() view returns (uint8)",
  "function reporters(uint256) view returns (address)",
  "function getReporters() view returns (address[])",
  "function getCouncil() view returns (address[])",
  "function threshold() view returns (uint8)",
  "function superThreshold() view returns (uint8)",
  "function councilThreshold() view returns (uint8)",
  "function govNonce() view returns (uint256)",
  "function paused() view returns (bool)",
  "function feedConfig(bytes32) view returns (FeedConfig)",
  "function latestRoundId(bytes32) view returns (uint64)",
  "function isReporter(address) view returns (bool)",
  "event RoundFinalized(bytes32 indexed feedId, uint64 indexed roundId, int192 price, uint64 updatedAt, uint32 signerBitmap, address transmitter)",
  "event ObservationAccepted(bytes32 indexed feedId, uint64 indexed roundId, address indexed reporter, int192 price)",
  "event GovernanceExecuted(uint256 indexed nonce, uint8 actionType, bytes32 actionHash)",
  "error BadSignature(uint8 reporterIndex)",
  "error PrecompileUnavailable(address)",
  "error JumpNeedsSupermajority(uint256,uint256,uint256)",
  "error WrongRound(uint64,uint64)",
]);

export const CLASSIC_ABI_HAND = parseAbi([
  "struct ClassicObservation { uint8 reporterIndex; int192 price; uint64 observedAt; bytes signature; }",
  "function transmit(bytes32 feedId, uint64 roundId, ClassicObservation[] obs)",
  "function observationDigest(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt) view returns (bytes32)",
  "function getReporters() view returns (address[])",
  "function latestRound(bytes32 feedId) view returns (uint64 roundId, int256 price, uint64 updatedAt)",
  "function decimals() view returns (uint8)",
  "function reporters(uint256) view returns (address)",
  "function threshold() view returns (uint8)",
  "function owner() view returns (address)",
  "event RoundFinalized(bytes32 indexed feedId, uint64 indexed roundId, int192 price, uint64 updatedAt, uint32 signerBitmap, address transmitter)",
]);

export const VAULT_ABI_HAND = parseAbi([
  "function deposit(uint256 amount)",
  "function withdraw(uint256 amount)",
  "function mint(uint256 amount)",
  "function repay(uint256 amount)",
  "function liquidate(address user, uint256 repayAmount)",
  "function positionOf(address user) view returns (uint256 collateral, uint256 debt, uint256 healthBps)",
  "function collateralValueUsd(address user) view returns (uint256)",
  "function maxMintable(address user) view returns (uint256)",
  "function qusd() view returns (address)",
  "function collateral() view returns (address)",
  "function totalDebt() view returns (uint256)",
  "function totalCollateral() view returns (uint256)",
]);

export const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
]);

export const PQC_ABI = parseAbi([
  "function pqcVerify(bytes pubkey, bytes signature, bytes message) view returns (bool)",
  "function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)",
]);
export const PQC_VERIFY_ADDR = "0x0000000000000000000000000000000000000a01" as const;
export const PQC_KEY_STATUS_ADDR = "0x0000000000000000000000000000000000000a02" as const;

function loadExported(name: string): Abi | undefined {
  const p = resolve(ABI_DIR, `${name}.json`);
  if (!existsSync(p)) return undefined;
  const j = JSON.parse(readFileSync(p, "utf8")) as Abi | { abi: Abi };
  return Array.isArray(j) ? (j as Abi) : (j as { abi: Abi }).abi;
}

const exportedOraqle = loadExported("OraqleAggregator");
const exportedClassic = loadExported("ClassicAggregator");
const exportedVault = loadExported("QVault");

export const ABI_SOURCE = {
  OraqleAggregator: exportedOraqle ? "contracts/abi" : "hand-written",
  ClassicAggregator: exportedClassic ? "contracts/abi" : "hand-written",
  QVault: exportedVault ? "contracts/abi" : "hand-written",
};

// Exported ABIs are typed loosely (Abi); hand-written ones keep full viem typing.
export const ORAQLE_ABI = (exportedOraqle ?? ORAQLE_ABI_HAND) as typeof ORAQLE_ABI_HAND;
export const CLASSIC_ABI = (exportedClassic ?? CLASSIC_ABI_HAND) as typeof CLASSIC_ABI_HAND;
export const VAULT_ABI = (exportedVault ?? VAULT_ABI_HAND) as typeof VAULT_ABI_HAND;

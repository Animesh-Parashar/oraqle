// Contract ABIs. The compiled ABIs from contracts/abi/*.json are snapshotted into
// src/abi-compiled/ by scripts/sync-deployments.mjs (runs before dev/build) and used
// as-is. The hand-written fragments below only fill in entries a compiled ABI lacks.
import { parseAbi, type Abi } from "viem";
import ClassicAggregatorAbi from "./abi-compiled/ClassicAggregator.json";
import OraqleAggregatorAbi from "./abi-compiled/OraqleAggregator.json";
import QUSDAbi from "./abi-compiled/QUSD.json";
import QVaultAbi from "./abi-compiled/QVault.json";

const OBS = "(uint8 reporterIndex, int192 price, uint64 observedAt, bytes signature)";

const aggregatorCommon = [
  "function latestRound(bytes32 feedId) view returns (uint64 roundId, int256 price, uint64 updatedAt)",
  "function getRound(bytes32 feedId, uint64 roundId) view returns ((uint64 roundId, int192 price, uint64 updatedAt, uint32 signerBitmap))",
  "function decimals() view returns (uint8)",
  "function threshold() view returns (uint8)",
  "function superThreshold() view returns (uint8)",
  "function paused() view returns (bool)",
  "function reporters(uint256) view returns (address)",
  "function getReporters() view returns (address[])",
  "function isReporter(address) view returns (bool)",
  "event RoundFinalized(bytes32 indexed feedId, uint64 indexed roundId, int192 price, uint64 updatedAt, uint32 signerBitmap, address indexed transmitter)",
  "event ObservationAccepted(bytes32 indexed feedId, uint64 indexed roundId, address indexed reporter, int192 price)",
] as const;

export const FALLBACK_ABIS: Record<string, Abi> = {
  OraqleAggregator: parseAbi([
    ...aggregatorCommon,
    `function transmit(bytes32 feedId, uint64 roundId, ${OBS}[] obs)`,
    "function observationMessage(bytes32 feedId, uint64 roundId, int192 price, uint64 observedAt) view returns (bytes)",
    "function council(uint256) view returns (address)",
    "function getCouncil() view returns (address[])",
    "function councilThreshold() view returns (uint8)",
    "function govNonce() view returns (uint256)",
    "event GovernanceExecuted(uint256 indexed nonce, uint8 indexed actionType, bytes32 actionHash)",
  ]),
  ClassicAggregator: parseAbi([
    ...aggregatorCommon,
    `function transmit(bytes32 feedId, uint64 roundId, ${OBS}[] obs)`,
    "function owner() view returns (address)",
  ]),
  QVault: parseAbi([
    "function positionOf(address user) view returns (uint256 collateral, uint256 debt, uint256 healthBps)",
    "function collateralValueUsd(address user) view returns (uint256)",
    "function oracle() view returns (address)",
    "function feedId() view returns (bytes32)",
    "function collateral() view returns (address)",
    "function qusd() view returns (address)",
    "event Deposited(address indexed user, uint256 amount)",
    "event Withdrawn(address indexed user, uint256 amount)",
    "event Minted(address indexed user, uint256 amount)",
    "event Repaid(address indexed user, uint256 amount)",
    "event Liquidated(address indexed user, address indexed liquidator, uint256 repaid, uint256 seized, uint256 price)",
  ]),
  QUSD: parseAbi([
    "function totalSupply() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function decimals() view returns (uint8)",
    "function symbol() view returns (string)",
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  ]),
};

export const PQC_KEY_STATUS_ABI = parseAbi([
  "function pqcKeyStatus(address account) view returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)",
]);

const COMPILED: Record<string, unknown[]> = {
  OraqleAggregator: OraqleAggregatorAbi,
  ClassicAggregator: ClassicAggregatorAbi,
  QVault: QVaultAbi,
  QUSD: QUSDAbi,
};

function merge(name: string): Abi {
  const compiled = COMPILED[name] as Abi | undefined;
  if (!compiled?.length) return FALLBACK_ABIS[name];
  const names = new Set(compiled.map((x) => ("name" in x ? x.name : undefined)));
  return [...compiled, ...FALLBACK_ABIS[name].filter((x) => !("name" in x) || !names.has(x.name))] as Abi;
}

export const ABIS: Record<string, Abi> = Object.fromEntries(Object.keys(FALLBACK_ABIS).map((k) => [k, merge(k)]));
export const abiSource: Record<string, "compiled" | "hand-written"> = Object.fromEntries(
  Object.keys(FALLBACK_ABIS).map((k) => [k, (COMPILED[k] as unknown[] | undefined)?.length ? "compiled" : "hand-written"]),
);
export const ERC20_ABI = ABIS.QUSD;

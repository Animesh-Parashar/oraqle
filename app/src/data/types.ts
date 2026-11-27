import type { Address, Hex } from "viem";
import type { FeedKey } from "../config";

export interface RoundInfo {
  feed: FeedKey;
  feedId: Hex;
  roundId: bigint;
  price: bigint; // 8 decimals
  updatedAt: number; // unix seconds
  signerBitmap: number;
  transmitter?: Address;
  txHash?: Hex;
  blockNumber?: bigint;
}

export interface FeedState {
  key: FeedKey;
  feedId: Hex;
  latest: RoundInfo | null;
  history: RoundInfo[]; // newest first
}

export interface AggMeta {
  address: Address;
  threshold: number | null;
  superThreshold: number | null;
  reportersCount: number;
  councilThreshold: number | null;
  councilSize: number;
  govNonce: bigint | null;
  paused: boolean | null;
  abi: "compiled" | "hand-written";
  latestBlock: bigint | null;
  scannedFrom: bigint | null;
}

export interface KeyStatus {
  registered: boolean;
  algorithmId: number;
  pubkey: Hex;
  possessionProven: boolean;
}

export interface Member {
  index: number;
  address: Address;
  qor1: string;
  key: KeyStatus | null;
  fingerprint: string | null; // keccak256(pubkey), short
  observations: number;
  lastSeen: number | null;
  label?: string;
}

export interface Observation {
  reporterIndex: number;
  reporter: Address;
  price: bigint;
  observedAt: bigint;
  signature: Hex;
  key: KeyStatus | null;
  message: Hex; // recomputed locally
  contractMessage: Hex | null; // from observationMessage() eth_call, when available
}

export interface RoundDetail {
  round: RoundInfo;
  aggregator: Address;
  txHash?: Hex;
  calldataBytes: number;
  gasUsed?: bigint;
  observations: Observation[];
  note?: string;
}

export interface Position {
  user: Address;
  label?: string;
  collateral: bigint;
  debt: bigint;
  healthBps: bigint;
  liquidated: boolean;
}

export interface Liquidation {
  user: Address;
  liquidator?: Address;
  repay?: bigint;
  seized?: bigint;
  txHash?: Hex;
}

export interface VaultState {
  kind: "oraqle" | "classic";
  address: Address;
  qusdSymbol: string;
  collateralSymbol: string;
  collateralDecimals: number;
  markPrice: bigint | null; // price the vault itself sees (its own oracle)
  refPrice: bigint | null; // Oraqle (honest) price, for "true" valuation
  totalCollateral: bigint;
  totalDebt: bigint; // qUSD supply, 18 dec
  positions: Position[];
  liquidations: Liquidation[];
}

export interface TwinSide {
  kind: "classic" | "oraqle";
  address: Address;
  latest: RoundInfo | null;
  history: { roundId: bigint; price: bigint; t: number }[]; // oldest first
  vault: VaultState | null;
}

export interface AttackStep {
  id: number;
  target: "classic" | "oraqle";
  title: string;
  detail?: string;
  success: boolean;
  result: string;
  error?: string;
  txHash?: string;
  price?: string;
}

export interface AttackLog {
  source: "demo" | "attack-log.json";
  generatedAt?: string;
  steps: AttackStep[];
}

export interface DataSource {
  mode: "demo" | "live";
  meta(): Promise<AggMeta>;
  feeds(): Promise<FeedState[]>;
  members(): Promise<{ reporters: Member[]; council: Member[] }>;
  round(feed: FeedKey, roundId: bigint | "latest"): Promise<RoundDetail>;
  /** step = number of attack-log steps revealed (demo replays state; live ignores it). */
  twin(step?: number): Promise<{ classic: TwinSide; oraqle: TwinSide }>;
  vault(kind: "oraqle" | "classic"): Promise<VaultState | null>;
  attackLog(): Promise<AttackLog | null>;
}

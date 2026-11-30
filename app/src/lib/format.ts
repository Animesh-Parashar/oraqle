import { formatUnits } from "viem";
import { PRICE_DECIMALS } from "../config";

export function fmtPrice(p: bigint | null | undefined, dp?: number): string {
  if (p === null || p === undefined) return "-";
  const n = Number(formatUnits(p, PRICE_DECIMALS));
  const d = dp ?? (Math.abs(n) >= 1000 ? 2 : Math.abs(n) >= 1 ? 2 : 6);
  return "$" + n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
}
export function fmtUsd(n: number | null | undefined, compact = false): string {
  if (n === null || n === undefined || !isFinite(n)) return "-";
  if (compact && Math.abs(n) >= 1e6) return "$" + (n / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 }) + "M";
  return "$" + n.toLocaleString("en-US", { maximumFractionDigits: n !== 0 && Math.abs(n) < 10 ? 2 : 0 });
}
export function fmtAmount(v: bigint, decimals: number, dp = 4): string {
  const n = Number(formatUnits(v, decimals));
  return n.toLocaleString("en-US", { maximumFractionDigits: dp });
}
export const toNum = (v: bigint, decimals: number) => Number(formatUnits(v, decimals));
export const short = (h: string, n = 6) => (h && h.length > 2 * n + 4 ? `${h.slice(0, n + 2)}…${h.slice(-n)}` : h);
export const bytesLen = (hex: string) => Math.max(0, (hex.length - 2) / 2);
export const fmtBytes = (n: number) => n.toLocaleString("en-US") + " B";

export function ago(ts: number | null | undefined, now = Date.now() / 1000): string {
  if (!ts) return "never";
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
export const utc = (ts: number) => new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 19) + "Z";
export const bitmapIndexes = (bm: number) => Array.from({ length: 16 }, (_, i) => i).filter((i) => (bm >> i) & 1);

import { describe, expect, it } from "vitest";
import { SOURCE_NAMES, median, reporterPrice, subsetFor, toFixed8, formatPrice, type SourceName } from "../src/sources.js";

describe("price math", () => {
  it("toFixed8 exact decimal parse + half-up rounding", () => {
    expect(toFixed8("1706.875")).toBe(170687500000n);
    expect(toFixed8("60838.92")).toBe(6083892000000n);
    expect(toFixed8("0.000000015")).toBe(2n);
    expect(toFixed8("0.000000014")).toBe(1n);
    expect(toFixed8("42")).toBe(4200000000n);
    expect(() => toFixed8("-1")).toThrow();
    expect(() => toFixed8("1e3")).toThrow();
  });
  it("median odd/even (floor avg like Solidity)", () => {
    expect(median([3n, 1n, 2n])).toBe(2n);
    expect(median([1n, 2n, 3n, 10n])).toBe(2n);
    expect(median([1n, 4n])).toBe(2n);
  });
  it("formatPrice", () => expect(formatPrice(170687500000n)).toBe("1706.875"));
});

describe("reporter subsets", () => {
  it("5 distinct subsets of 3 distinct sources, every source used", () => {
    const subs = [0, 1, 2, 3, 4].map(subsetFor);
    for (const s of subs) expect(new Set(s).size).toBe(3);
    expect(new Set(subs.map((s) => [...s].sort().join())).size).toBe(5);
    expect(new Set(subs.flat()).size).toBe(7);
  });
  it("uses own subset, medians it", async () => {
    const px: Record<string, bigint> = { binance: 100n, coinbase: 101n, kraken: 102n, okx: 103n, bybit: 104n, bitstamp: 105n, gemini: 106n };
    const fq = async (s: SourceName) => ({ source: s, price: px[s], url: "x", ms: 1 });
    const a = await reporterPrice(0, "ETH/USD", { fetchQuoteImpl: fq });
    expect(a.subset).toEqual(["binance", "kraken", "bybit"]);
    expect(a.price).toBe(102n);
    expect(a.fallback).toBe(false);
  });
  it("tops up from other sources when its own are down", async () => {
    const down = new Set<SourceName>(["kraken", "bybit"]);
    const fq = async (s: SourceName) => { if (down.has(s)) throw new Error(`${s}: timeout`); return { source: s, price: 100n + BigInt(SOURCE_NAMES.indexOf(s)), url: "x", ms: 1 }; };
    const a = await reporterPrice(0, "ETH/USD", { fetchQuoteImpl: fq });
    expect(a.fallback).toBe(true);
    expect(a.quotes.map((q) => q.source)).toEqual(["binance", "coinbase"]);
    expect(a.errors.length).toBe(2);
  });
  it("throws when < 2 sources anywhere", async () => {
    const fq = async (s: SourceName): Promise<never> => { throw new Error(`${s} down`); };
    await expect(reporterPrice(1, "BTC/USD", { fetchQuoteImpl: fq })).rejects.toThrow(/only 0 sources/);
  });
});

import { describe, expect, it } from "vitest";
import { buildObservations, decide } from "../src/transmitter.js";

const latest = { roundId: 4n, price: 100_000n, updatedAt: 1000n };
describe("transmitter decisions", () => {
  it("bootstrap when no round", () => expect(decide({ latest: { roundId: 0n, price: 0n, updatedAt: 0n }, now: 1, heartbeatS: 600, deviationBps: 50 }).go).toBe(true));
  it("heartbeat", () => {
    expect(decide({ latest, refPrice: 100_000n, now: 1599, heartbeatS: 600, deviationBps: 50 }).go).toBe(false);
    expect(decide({ latest, refPrice: 100_000n, now: 1600, heartbeatS: 600, deviationBps: 50 }).go).toBe(true);
  });
  it("deviation >= 0.5% both directions", () => {
    expect(decide({ latest, refPrice: 100_499n, now: 1001, heartbeatS: 600, deviationBps: 50 }).go).toBe(false);
    expect(decide({ latest, refPrice: 100_500n, now: 1001, heartbeatS: 600, deviationBps: 50 }).go).toBe(true);
    expect(decide({ latest, refPrice: 99_500n, now: 1001, heartbeatS: 600, deviationBps: 50 }).go).toBe(true);
  });
  it("observations sorted strictly by index, deduped", () => {
    const o = buildObservations([3, 1, 3, 0].map((index) => ({ index, price: BigInt(index), observedAt: 1n, signature: "0x" })));
    expect(o.map((x) => x.reporterIndex)).toEqual([0, 1, 3]);
  });
});

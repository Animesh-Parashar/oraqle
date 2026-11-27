import type { AttackLog, AttackStep } from "./types";

type J = Record<string, unknown>;
const pick = (o: J, ...keys: string[]) => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== "") return o[k];
  return undefined;
};
const str = (v: unknown) => (v === undefined ? undefined : typeof v === "string" ? v : JSON.stringify(v));

/**
 * Tolerant normalizer for deployments/attack-log.json. Preferred schema:
 * { generatedAt, steps: [{ target: "classic"|"oraqle", title, detail?, price?, success: bool,
 *   result: "human-readable outcome", error?: "BadSignature(0)", txHash? }] }
 * Also accepts arrays at the root or under entries/attacks/log/attempts/events and
 * common aliases (status/outcome, reverted, tx/hash, oracle/twin/contract...).
 */
export function normalizeAttackLog(j: unknown): AttackLog | null {
  let arr: unknown = j;
  let root: J = {};
  if (j && !Array.isArray(j) && typeof j === "object") {
    root = j as J;
    arr = pick(root, "steps", "entries", "attacks", "log", "attempts", "events", "timeline");
    if (!arr) {
      // { classic: [...], oraqle: [...] }
      const c = root.classic, o = root.oraqle;
      if (Array.isArray(c) || Array.isArray(o))
        arr = [...((c as J[]) ?? []).map((x) => ({ target: "classic", ...x })), ...((o as J[]) ?? []).map((x) => ({ target: "oraqle", ...x }))];
    }
  }
  if (!Array.isArray(arr)) return null;
  const steps: AttackStep[] = arr.map((raw, i) => {
    const o = (raw ?? {}) as J;
    const tgt = String(pick(o, "target", "twin", "oracle", "against", "contract", "aggregator", "system") ?? "").toLowerCase();
    const resultRaw = pick(o, "result", "status", "outcome");
    const err = str(pick(o, "error", "reason", "revertReason", "revert", "errorName"));
    let success: boolean;
    if (typeof o.success === "boolean") success = o.success;
    else if (typeof o.reverted === "boolean") success = !o.reverted;
    else if (typeof resultRaw === "boolean") success = resultRaw;
    else {
      const r = String(resultRaw ?? "").toLowerCase();
      success = !err && !/revert|reject|fail|error|denied|blocked/.test(r) && (/success|accept|ok|drain|mined|finali|liquidat|mint/.test(r) || r === "");
    }
    return {
      id: ((n) => (Number.isFinite(n) ? n : i + 1))(Number(pick(o, "step", "id") ?? i + 1)),
      target: tgt.includes("classic") || tgt.includes("ecdsa") ? "classic" : "oraqle",
      title: str(pick(o, "title", "attempt", "action", "name", "attack", "description", "kind")) ?? `Attempt ${i + 1}`,
      detail: str(pick(o, "detail", "details", "note", "notes", "explanation")),
      success,
      result: str(typeof resultRaw === "boolean" ? undefined : resultRaw) ?? (success ? "accepted" : "reverted"),
      error: err,
      txHash: str(pick(o, "txHash", "tx", "hash", "transactionHash")),
      price: str(pick(o, "price", "forgedPrice", "fakePrice")),
    };
  });
  return { source: "attack-log.json", generatedAt: str(pick(root, "generatedAt", "timestamp", "date")), steps };
}

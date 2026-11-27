/**
 * Demo roles: one mnemonic, HD index m/44'/60'/0'/0/i.
 */
import { deriveUnifiedAccount, type UnifiedAccount } from "@qorechain/sdk";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Hex } from "viem";
import { requireMnemonic } from "./config.js";

export type RoleName =
  | "deployer" | "transmitter"
  | "R0" | "R1" | "R2" | "R3" | "R4"
  | "C0" | "C1" | "C2"
  | "attacker" | "alice" | "bob";

export interface RoleSpec {
  role: RoleName;
  index: number;
  kind: "deployer" | "transmitter" | "reporter" | "council" | "attacker" | "user";
  /** Needs (beyond a registered PQ key). */
  needs: string;
}

export const ROLES: RoleSpec[] = [
  { role: "deployer", index: 0, kind: "deployer", needs: "QOR, PQ key, unscoped window (deploys)" },
  { role: "transmitter", index: 1, kind: "transmitter", needs: "QOR, PQ key, scoped window [Oraqle, Classic]" },
  ...[0, 1, 2, 3, 4].map((i) => ({ role: `R${i}` as RoleName, index: 2 + i, kind: "reporter" as const, needs: "PQ key (+ possession proof)" })),
  ...[0, 1, 2].map((i) => ({ role: `C${i}` as RoleName, index: 7 + i, kind: "council" as const, needs: "PQ key" })),
  { role: "attacker", index: 10, kind: "attacker", needs: "QOR, PQ key, window" },
  { role: "alice", index: 11, kind: "user", needs: "QOR, fETH, PQ key, window" },
  { role: "bob", index: 12, kind: "user", needs: "QOR, fETH, PQ key, window" },
];

export const REPORTER_INDEXES = [2, 3, 4, 5, 6];
export const COUNCIL_INDEXES = [7, 8, 9];

export interface Role extends RoleSpec {
  acc: UnifiedAccount;
  /** viem secp256k1 account (same key as the native lane). */
  evm: PrivateKeyAccount;
}

const cache = new Map<string, Role>();

export async function role(nameOrIndex: RoleName | number, mnemonic = requireMnemonic()): Promise<Role> {
  const spec = typeof nameOrIndex === "number"
    ? ROLES.find((r) => r.index === nameOrIndex) ?? { role: `#${nameOrIndex}` as RoleName, index: nameOrIndex, kind: "user" as const, needs: "" }
    : ROLES.find((r) => r.role === nameOrIndex);
  if (!spec) throw new Error(`unknown role ${nameOrIndex}`);
  const key = `${mnemonic.slice(0, 12)}|${spec.index}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const acc = await deriveUnifiedAccount(mnemonic, spec.index);
  const r: Role = { ...spec, acc, evm: privateKeyToAccount(normalizePk(acc.privateKey)) };
  cache.set(key, r);
  return r;
}

export const reporter = (i: number, m?: string) => role(`R${i}` as RoleName, m);
export const councilMember = (i: number, m?: string) => role(`C${i}` as RoleName, m);
export async function allRoles(m?: string): Promise<Role[]> {
  return Promise.all(ROLES.map((r) => role(r.role, m)));
}

export function normalizePk(pk: string): Hex {
  const h = pk.startsWith("0x") ? pk : `0x${pk}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("unexpected private key format from SDK");
  return h as Hex;
}

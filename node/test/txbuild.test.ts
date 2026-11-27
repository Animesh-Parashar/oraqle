import { describe, expect, it } from "vitest";
import { EthNativeSigner, generateMnemonic, deriveUnifiedAccount, verifyProofOfPossession } from "@qorechain/sdk";
import { TxRaw, TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { bankSendMsg, registerPqcMsg, windowMsg } from "../src/chain.js";
import { nativeFee, COSMOS_CHAIN_ID } from "../src/config.js";

describe("native tx building (offline)", async () => {
  const acc = await deriveUnifiedAccount(generateMnemonic(256), 1);
  const sign = (mode: "hybrid" | "classical", messages: any[]) =>
    TxRaw.decode(new EthNativeSigner(acc, { signMode: mode }).sign({ chainId: COSMOS_CHAIN_ID, accountNumber: 7n, sequence: 3n, fee: nativeFee(), messages, signBytesVersion: "v2" }).txRawBytes);

  it("hybrid MsgOpenEVMWindow carries the scope and a PQC extension", () => {
    const raw = sign("hybrid", [windowMsg(acc, { blocks: 17280n, maxTxs: 300n, maxValue: 225_000_000n, allowedTargets: ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"] })]);
    const body = TxBody.decode(raw.bodyBytes);
    expect(body.messages[0].typeUrl).toBe("/qorechain.pqc.v1.MsgOpenEVMWindow");
    expect(Buffer.from(body.messages[0].value).toString("latin1")).toContain("0x2222222222222222222222222222222222222222");
    const ext = [...body.extensionOptions, ...body.nonCriticalExtensionOptions];
    expect(ext.length).toBeGreaterThan(0);
    expect(raw.bodyBytes.length).toBeGreaterThan(4627); // ML-DSA-87 sig inside
    expect(raw.signatures[0].length).toBe(64);
  });
  it("window builder rejects bad bounds locally", () => {
    expect(() => windowMsg(acc, { blocks: 17281n, maxTxs: 1n, maxValue: 1n })).toThrow();
    expect(() => windowMsg(acc, { blocks: 10n, maxTxs: 1n, maxValue: 1n, allowedTargets: Array(17).fill(0).map((_, i) => `0x${(i + 1).toString(16).padStart(40, "0")}`) })).toThrow();
  });
  it("classical PQC key registration with a valid proof of possession", () => {
    const m = registerPqcMsg(acc);
    const raw = sign("classical", [m]);
    const body = TxBody.decode(raw.bodyBytes);
    expect(body.messages[0].typeUrl).toMatch(/MsgRegisterPQCKey/);
    expect(body.extensionOptions.length + body.nonCriticalExtensionOptions.length).toBe(0);
    const v = m.value as { proofOfPossession?: Uint8Array; publicKey?: Uint8Array };
    expect(verifyProofOfPossession({ chainId: COSMOS_CHAIN_ID, account: acc.cosmos, publicKey: acc.pqc.publicKey, proof: v.proofOfPossession! })).toBe(true);
  });
  it("multi-send", () => {
    const raw = sign("hybrid", [bankSendMsg(acc.cosmos, acc.cosmos, 5n), bankSendMsg(acc.cosmos, acc.cosmos, 6n)]);
    expect(TxBody.decode(raw.bodyBytes).messages.length).toBe(2);
  });
});

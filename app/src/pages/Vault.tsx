import { useState } from "react";
import { Chip, Empty, ErrorBox, Hash, I, Loading, Panel, Stat, TxLink } from "../components/ui";
import { PRICE_DECIMALS, TOKENS } from "../config";
import { useSource } from "../data";
import { fmtAmount, fmtPrice, fmtUsd, toNum } from "../lib/format";
import { usePoll } from "../lib/poll";
import { vaultNumbers } from "./QDay";

function health(bps: bigint, debt: bigint) {
  if (debt === 0n) return { text: "∞", tone: "ok" as const };
  const pct = Number(bps) / 100;
  return { text: pct > 99_999 ? ">99,999%" : pct.toLocaleString("en-US", { maximumFractionDigits: 0 }) + "%", tone: pct >= 150 ? ("ok" as const) : pct >= 120 ? ("warn" as const) : ("bad" as const) };
}

export default function Vault() {
  const src = useSource();
  const demo = src.mode === "demo";
  const [kind, setKind] = useState<"oraqle" | "classic">("oraqle");
  const v = usePoll(() => src.vault(kind), [src, kind], 10000);
  const s = v.data;
  const n = vaultNumbers(s ?? null);
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="kicker">Consumer demo · CDP stablecoin</div>
          <h1>qUSD Vault</h1>
          <p className="lede">Deposit fETH, mint qUSD against it. MCR 150 %, liquidation at 120 % with a 10 % bonus, prices older than the staleness window are refused. The vault has <b>no admin</b> — its only trust anchor is the oracle.</p>
        </div>
        <div className="seg">
          <button className={kind === "oraqle" ? "on" : ""} onClick={() => setKind("oraqle")}>qUSD · Oraqle</button>
          <button className={kind === "classic" ? "on" : ""} onClick={() => setKind("classic")}>qUSD-classic · ECDSA twin</button>
        </div>
      </div>
      {v.error && <ErrorBox error={v.error} />}
      {!s && v.loading && <Loading what="Reading vault" />}
      {v.data === null && <Empty>The {kind} vault isn't deployed yet.</Empty>}
      {s && n && (
        <>
          <div className="stats-row">
            <Stat label="Oracle price (vault sees)" value={<span className="mono">{fmtPrice(s.markPrice)}</span>} sub={kind === "classic" && s.refPrice && s.markPrice !== s.refPrice ? <span className="txt-bad">Oraqle says {fmtPrice(s.refPrice)}</span> : "ETH/USD"} tone={kind === "classic" && s.refPrice && s.markPrice !== s.refPrice ? "bad" : "ok"} />
            <Stat label="Collateral locked" value={<span className="mono">{n.coll.toLocaleString("en-US", { maximumFractionDigits: 3 })} fETH</span>} sub={`${fmtUsd(n.tvl, true)} at true price`} />
            <Stat label={`${s.qusdSymbol} outstanding`} value={<span className="mono">{n.debt.toLocaleString("en-US", { maximumFractionDigits: 0 })}</span>} sub={n.tvl ? `collateral ratio ${((n.tvl / Math.max(n.debt, 1e-9)) * 100).toFixed(0)}%` : ""} />
            <Stat label="Bad debt" value={<span className="mono">{fmtUsd(n.badDebt, true)}</span>} sub={`${n.victims} liquidation victim(s)`} tone={n.badDebt > 0 ? "bad" : "ok"} />
          </div>
          <Panel kicker="positionOf(user)" title="Positions" right={<Hash value={s.address} n={5} />}>
            {s.positions.length === 0 ? <Empty>No open positions found in the scanned range.</Empty> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>User</th><th className="num">Collateral</th><th className="num hide-sm">Value</th><th className="num">Debt</th><th className="num">Health</th><th>Status</th></tr></thead>
                  <tbody>
                    {s.positions.map((p) => {
                      const h = health(p.healthBps, p.debt);
                      const val = toNum(p.collateral, s.collateralDecimals) * toNum(s.refPrice ?? s.markPrice ?? 0n, PRICE_DECIMALS);
                      return (
                        <tr key={p.user}>
                          <td><div className="user-cell">{p.label && <b>{p.label}</b>}<Hash value={p.user} n={4} /></div></td>
                          <td className="num mono">{fmtAmount(p.collateral, s.collateralDecimals, 3)} fETH</td>
                          <td className="num mono hide-sm">{fmtUsd(val)}</td>
                          <td className="num mono">{fmtAmount(p.debt, 18, 2)}</td>
                          <td className="num"><Chip tone={h.tone}>{h.text}</Chip></td>
                          <td>{p.liquidated ? <Chip tone="bad" icon={I.cross}>liquidated</Chip> : /attack/i.test(p.label ?? "") ? <Chip tone="bad">attacker</Chip> : <Chip tone="ok">open</Chip>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          <Panel kicker="Liquidated events" title="Liquidations">
            {s.liquidations.length === 0 ? <Empty>No liquidations. {kind === "oraqle" && "Forged prices can't reach this vault."}</Empty> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th>User</th><th className="hide-sm">Liquidator</th><th className="num">Repaid</th><th className="num">Seized</th><th>Tx</th></tr></thead>
                  <tbody>
                    {s.liquidations.map((l, i) => (
                      <tr key={i}>
                        <td><Hash value={l.user} n={4} /></td>
                        <td className="hide-sm">{l.liquidator ? <Hash value={l.liquidator} n={4} /> : "—"}</td>
                        <td className="num mono">{l.repay !== undefined ? fmtAmount(l.repay, 18, 2) : "—"}</td>
                        <td className="num mono">{l.seized !== undefined ? `${fmtAmount(l.seized, s.collateralDecimals, 3)} fETH` : "—"}</td>
                        <td><TxLink hash={l.txHash} demo={demo} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
          <Panel kicker="Interact" title="Use the vault">
            <p className="fine">The dashboard is read-only. Interact with <code>QVault</code> via the scripts in <code>node/</code> or MetaMask (custom network: RPC <span className="mono">https://evm-testnet.qore.host</span>, chain id <span className="mono">9800</span>, symbol QOR). Collateral token fETH <span className="mono">{TOKENS.fETH.address}</span>: <code>approve(vault)</code> → <code>deposit(amount)</code> → <code>mint(amount)</code>.</p>
          </Panel>
        </>
      )}
    </div>
  );
}

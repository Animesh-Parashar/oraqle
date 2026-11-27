import { useEffect, useState } from "react";
import { Chip, Empty, ErrorBox, ForgedChip, I, Loading, RejectedChip, Sparkline, TxLink, VerifiedChip } from "../components/ui";
import { ECDSA, ML_DSA_87, PRICE_DECIMALS } from "../config";
import { useSource } from "../data";
import type { AttackStep, TwinSide, VaultState } from "../data/types";
import { fmtPrice, fmtUsd, short, toNum } from "../lib/format";
import { usePoll } from "../lib/poll";

const STEP_MS = 1900;

export function vaultNumbers(v: VaultState | null) {
  if (!v) return null;
  const ref = v.refPrice ?? v.markPrice;
  const px = ref ? toNum(ref, PRICE_DECIMALS) : 0;
  const coll = toNum(v.totalCollateral, v.collateralDecimals);
  const debt = toNum(v.totalDebt, 18);
  const badDebt = v.positions.length
    ? v.positions.reduce((a, p) => a + Math.max(0, toNum(p.debt, 18) - toNum(p.collateral, v.collateralDecimals) * px), 0)
    : Math.max(0, debt - coll * px);
  const victims = new Set(v.positions.filter((p) => p.liquidated && !/attack/i.test(p.label ?? "")).map((p) => p.user.toLowerCase()));
  for (const l of v.liquidations) if (l.user) victims.add(l.user.toLowerCase());
  return { tvl: coll * px, coll, debt, badDebt, victims: victims.size, solvent: badDebt < 1 };
}

function TwinCol({ side, flash }: { side: TwinSide; flash: boolean }) {
  const classic = side.kind === "classic";
  const n = vaultNumbers(side.vault);
  const honest = side.vault?.refPrice;
  const price = side.latest?.price ?? null;
  const forged = classic && price !== null && honest != null && honest > 0n && (price * 100n < honest * 90n || price * 100n > honest * 110n);
  return (
    <section className={`twin twin-${side.kind} ${forged || (n && !n.solvent) ? "twin-hit" : ""} ${flash ? "flash" : ""}`}>
      <header className="twin-head">
        <div>
          <div className="kicker">{classic ? "Classical twin · industry standard" : "Oraqle · post-quantum"}</div>
          <h2>{classic ? "ClassicAggregator" : "OraqleAggregator"}</h2>
          <div className="mono dim small">{classic ? `${ECDSA.name} · ecrecover · ${ECDSA.sigBytes}-B sigs` : `${ML_DSA_87.name} · pqcVerify · ${ML_DSA_87.sigBytes.toLocaleString()}-B sigs`}</div>
        </div>
        {classic ? (forged ? <ForgedChip big label="FORGED PRICE" /> : <Chip tone="warn">keys leaked</Chip>) : <VerifiedChip big />}
      </header>
      <div className="twin-price">
        <span className="lbl">ETH / USD</span>
        <span className={`mono huge ${forged ? "txt-bad" : ""}`}>{fmtPrice(price)}</span>
        {side.latest && <span className="mono dim small">round #{side.latest.roundId.toString()}</span>}
      </div>
      <Sparkline points={side.history.map((h) => Number(h.price) / 10 ** PRICE_DECIMALS)} tone={classic ? "bad" : "ok"} log height={56} />
      {n ? (
        <div className="twin-stats">
          <div><span className="lbl">Collateral (true value)</span><span className="mono">{fmtUsd(n.tvl, true)}</span><span className="dim small">{n.coll.toLocaleString("en-US", { maximumFractionDigits: 2 })} fETH</span></div>
          <div><span className="lbl">{side.vault?.qusdSymbol} supply</span><span className="mono">{n.debt.toLocaleString("en-US", { maximumFractionDigits: 0 })}</span></div>
          <div className={n.badDebt > 0 ? "bad" : "good"}><span className="lbl">Bad debt</span><span className="mono">{fmtUsd(n.badDebt, true)}</span></div>
          <div className={n.victims > 0 ? "bad" : "good"}><span className="lbl">Honest users liquidated</span><span className="mono">{n.victims}</span></div>
        </div>
      ) : (
        <Empty>Vault not deployed.</Empty>
      )}
      <div className={`twin-verdict ${n && !n.solvent ? "v-bad" : forged ? "v-bad" : "v-ok"}`}>
        {n && !n.solvent ? <>{I.cross} DRAINED — vault insolvent</> : forged ? <>{I.cross} ORACLE COMPROMISED</> : <>{I.shield} SOLVENT — every price ML-DSA-verified</>}
      </div>
    </section>
  );
}

function StepRow({ s, demo, fresh }: { s: AttackStep; demo: boolean; fresh: boolean }) {
  const classic = s.target === "classic";
  const bad = s.success && classic;
  return (
    <li className={`tl-item ${classic ? "tl-classic" : "tl-oraqle"} ${fresh ? "fresh" : ""}`}>
      <div className="tl-dot">{s.id}</div>
      <div className="tl-body">
        <div className="tl-top">
          <span className={`tag ${classic ? "tag-bad" : "tag-ok"}`}>{classic ? "CLASSIC · ECDSA" : "ORAQLE · ML-DSA-87"}</span>
          <span className="tl-title">{s.title}</span>
        </div>
        {s.detail && <div className="tl-detail">{s.detail}</div>}
        <div className="tl-result">
          <span className="tl-arrow">→</span>
          {s.success ? (bad ? <ForgedChip label="ACCEPTED · EXPLOITED" /> : <Chip tone="warn">ACCEPTED</Chip>) : <RejectedChip reason={s.error} />}
          <span className="tl-res-text">{s.result}</span>
          <span className="tl-tx"><TxLink hash={s.txHash} demo={demo} /></span>
        </div>
      </div>
    </li>
  );
}

export default function QDay() {
  const src = useSource();
  const demo = src.mode === "demo";
  const log = usePoll(() => src.attackLog(), [src], 30000);
  const total = log.data?.steps.length ?? 0;
  const [step, setStep] = useState<number | null>(null); // null = show everything (final state)
  const [playing, setPlaying] = useState(false);
  const shown = step ?? total;
  const twin = usePoll(() => src.twin(shown), [src, demo ? shown : 0], 8000);

  useEffect(() => {
    if (!playing) return;
    if (shown >= total) { setPlaying(false); return; }
    const t = setTimeout(() => setStep(shown + 1), shown === 0 ? 900 : STEP_MS);
    return () => clearTimeout(t);
  }, [playing, shown, total]);

  const lastStep = shown > 0 ? log.data?.steps[shown - 1] : undefined;
  const steps = log.data?.steps.slice(0, shown) ?? [];
  const classicWins = (log.data?.steps ?? []).filter((s) => s.target === "classic" && s.success).length;
  const oraqleBlocks = (log.data?.steps ?? []).filter((s) => s.target === "oraqle" && !s.success).length;

  return (
    <div className="page qday">
      <div className="page-head">
        <div>
          <div className="kicker">The Q-Day drill</div>
          <h1>Q-Day Lab</h1>
          <p className="lede">Two identical oracles and two identical vaults, fed the same live prices by the <b>same five reporters</b>. The only difference is the signature scheme. On Q-Day the reporters' secp256k1 keys are recovered — we simulate it by publishing them. Then we attack both.</p>
        </div>
        <div className="replay">
          <button className="btn btn-primary" onClick={() => { setStep(0); setPlaying(true); }} disabled={!total}>{I.bolt} {playing ? "Replaying…" : "Replay Q-Day drill"}</button>
          <div className="replay-sub">
            <button className="btn btn-sm" disabled={!total || shown <= 0} onClick={() => { setPlaying(false); setStep(Math.max(0, shown - 1)); }}>◀</button>
            <span className="mono">{shown}/{total}</span>
            <button className="btn btn-sm" disabled={!total || shown >= total} onClick={() => { setPlaying(false); setStep(Math.min(total, shown + 1)); }}>▶</button>
            <button className="btn btn-sm" onClick={() => { setPlaying(false); setStep(null); }}>end</button>
          </div>
        </div>
      </div>

      {twin.error && <ErrorBox error={twin.error} />}
      {!twin.data && twin.loading && <Loading what="Reading both twins" />}
      {twin.data && (
        <div className="twins">
          <TwinCol side={twin.data.classic} flash={!!lastStep && lastStep.target === "classic" && playing} />
          <div className="twins-vs" aria-hidden><span>VS</span></div>
          <TwinCol side={twin.data.oraqle} flash={!!lastStep && lastStep.target === "oraqle" && playing} />
        </div>
      )}

      <section className="panel">
        <header className="panel-head">
          <div>
            <div className="kicker">attack-log.json · attempt → result → tx</div>
            <h2>Attack timeline</h2>
          </div>
          {log.data && (
            <div className="chips">
              <Chip tone="bad">{classicWins} classic exploits landed</Chip>
              <Chip tone="info" icon={I.shield}>{oraqleBlocks}/{oraqleBlocks} Oraqle attacks rejected</Chip>
            </div>
          )}
        </header>
        {!log.data && !log.loading && (
          <Empty>
            No attack log published yet. Run <code>npm run attack</code> in <code>node/</code> (writes <code>deployments/attack-log.json</code>), then <code>npm run sync</code> here — or <a href="?demo=1#/qday">view the demo drill</a>.
          </Empty>
        )}
        {log.data && (
          <ol className="timeline">
            {shown === 0 && <li className="tl-wait muted">{playing ? "Leaking reporter keys…" : "Press replay to start."}</li>}
            {steps.map((s, i) => <StepRow key={s.id + ":" + i} s={s} demo={demo || log.data!.source === "demo"} fresh={playing && i === steps.length - 1} />)}
          </ol>
        )}
        {log.data?.generatedAt && <p className="fine">Log generated {log.data.generatedAt}{log.data.source === "demo" ? " · demo data" : ""}. Leaked keys: <span className="mono">docs/LEAKED_KEYS.md</span>.</p>}
      </section>

      <section className="panel why">
        <h2>Why Oraqle survives</h2>
        <div className="why-grid">
          <div><b>Forgery needs the ML-DSA secret key.</b><p>Leaked secp256k1 keys sign nothing Oraqle accepts. Random 4,627-byte blobs fail lattice verification.</p></div>
          <div><b>Replays are domain-separated.</b><p>Every signed message binds <span className="mono">chainid ‖ aggregator ‖ feedId ‖ roundId ‖ price ‖ observedAt</span>.</p></div>
          <div><b>Keys live in the chain's registry.</b><p>Reporter pubkeys come from <span className="mono">pqcKeyStatus</span> with proof of possession — no admin can swap them in.</p></div>
          <div><b>No classical owner.</b><p>Governance is a 2-of-3 ML-DSA-87 council; there is no ECDSA admin key to steal on Q-Day. Contract <span className="mono">{short(twin.data?.oraqle.address ?? "0x", 4)}</span>.</p></div>
        </div>
      </section>
    </div>
  );
}

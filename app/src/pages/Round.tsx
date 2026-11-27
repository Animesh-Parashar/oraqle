import { mldsa87 } from "@qorechain/pqc";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { hexToBytes, type Hex } from "viem";
import { Bitmap, ByteBar, Chip, ErrorBox, ForgedChip, Hash, I, Loading, Stat, TxLink, VerifiedChip } from "../components/ui";
import { FEEDS, ML_DSA_87, PQC_KEY_STATUS, PQC_VERIFY, feedByKey, type FeedKey } from "../config";
import { useSource } from "../data";
import type { Observation } from "../data/types";
import { ago, bytesLen, fmtBytes, fmtPrice, short, utc } from "../lib/format";
import { splitMessage } from "../lib/obs";
import { usePoll } from "../lib/poll";

type Tamper = "none" | "price" | "sig";
type VState = { status: "pending" | "running" | "ok" | "bad" | "nokey"; ms?: number };

function tamperBytes(o: Observation, t: Tamper): { msg: Uint8Array; sig: Uint8Array } {
  const msg = hexToBytes(o.message);
  const sig = hexToBytes(o.signature);
  if (t === "price") msg[13 + 32 + 20 + 32 + 8 + 23] ^= 0x01; // flip lowest bit of the int192 price
  if (t === "sig") sig[1000] ^= 0x80;
  return { msg, sig };
}

function keyOk(o: Observation) {
  return !!o.key && o.key.registered && o.key.algorithmId === 1 && o.key.possessionProven && bytesLen(o.key.pubkey) === ML_DSA_87.pubkeyBytes;
}

export default function Round() {
  const src = useSource();
  const nav = useNavigate();
  const params = useParams();
  const feed: FeedKey = (params.feed && feedByKey(params.feed)?.key) || "ETH/USD";
  const roundParam = params.roundId && /^\d+$/.test(params.roundId) ? BigInt(params.roundId) : "latest";
  const detail = usePoll(() => src.round(feed, roundParam), [src, feed, String(roundParam)], 0);
  const d = detail.data;
  const demo = src.mode === "demo";

  const [tamper, setTamper] = useState<Tamper>("none");
  const [vs, setVs] = useState<VState[]>([]);
  const [runId, setRunId] = useState(0);
  const [input, setInput] = useState("");
  const totalMs = useRef(0);

  // When "latest" resolves, pin the URL to the concrete round.
  useEffect(() => {
    if (d && roundParam === "latest") nav(`/round/${feed.replace("/", "-")}/${d.round.roundId}`, { replace: true });
  }, [d, roundParam, feed, nav]);

  // Re-verify every signature client-side, one by one (visible cascade).
  useEffect(() => {
    if (!d) return;
    let alive = true;
    const obs = d.observations;
    setVs(obs.map(() => ({ status: "pending" })));
    totalMs.current = 0;
    (async () => {
      await new Promise((r) => setTimeout(r, 350));
      for (let i = 0; i < obs.length && alive; i++) {
        setVs((v) => v.map((x, j) => (j === i ? { status: "running" } : x)));
        await new Promise((r) => setTimeout(r, 220));
        const o = obs[i];
        let st: VState;
        if (!keyOk(o)) st = { status: "nokey" };
        else {
          const { msg, sig } = tamperBytes(o, tamper);
          const t0 = performance.now();
          const ok = mldsa87.verify(hexToBytes(o.key!.pubkey), msg, sig);
          const ms = performance.now() - t0;
          totalMs.current += ms;
          st = { status: ok ? "ok" : "bad", ms };
        }
        if (alive) setVs((v) => v.map((x, j) => (j === i ? st : x)));
      }
    })();
    return () => { alive = false; };
  }, [d, tamper, runId]);

  const done = vs.length > 0 && vs.every((v) => v.status !== "pending" && v.status !== "running");
  const okCount = vs.filter((v) => v.status === "ok").length;
  const median = useMemo(() => {
    if (!d?.observations.length) return null;
    const s = d.observations.map((o) => o.price).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2n;
  }, [d]);

  const go = (f: FeedKey, r: string) => nav(`/round/${f.replace("/", "-")}/${r}`);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="kicker">Don't trust — verify</div>
          <h1>Round Inspector</h1>
          <p className="lede">Fetches the <code>transmit()</code> transaction, decodes each observation, rebuilds the exact signed bytes, pulls each reporter's key from the chain's PQ registry (<code>pqcKeyStatus</code> at <span className="mono">{short(PQC_KEY_STATUS, 4)}</span>) and re-runs ML-DSA-87 verification <b>here, in your browser</b>.</p>
        </div>
        <form className="round-picker" onSubmit={(e) => { e.preventDefault(); if (/^\d+$/.test(input)) go(feed, input); }}>
          <div className="seg">
            {FEEDS.map((f) => (
              <button type="button" key={f.key} className={f.key === feed ? "on" : ""} onClick={() => nav(`/round/${f.key.replace("/", "-")}/latest`)}>{f.key}</button>
            ))}
          </div>
          <div className="picker-row">
            <button type="button" className="btn btn-sm" disabled={!d || d.round.roundId <= 1n} onClick={() => d && go(feed, String(d.round.roundId - 1n))}>←</button>
            <input className="input mono" inputMode="numeric" placeholder={d ? `#${d.round.roundId}` : "round #"} value={input} onChange={(e) => setInput(e.target.value.replace(/\D/g, ""))} aria-label="Round id" />
            <button type="button" className="btn btn-sm" disabled={!d} onClick={() => d && go(feed, String(d.round.roundId + 1n))}>→</button>
            <button type="button" className="btn btn-sm" onClick={() => go(feed, "latest")}>latest</button>
          </div>
        </form>
      </div>

      {detail.error && <ErrorBox error={detail.error} />}
      {!d && detail.loading && <Loading what={demo ? "Signing demo observations with ML-DSA-87" : "Fetching transmit() calldata"} />}

      {d && (
        <>
          <div className="stats-row">
            <Stat label={`${d.round.feed} · round #${d.round.roundId}`} value={<span className="mono">{fmtPrice(d.round.price)}</span>} sub={<span title={utc(d.round.updatedAt)}>{ago(d.round.updatedAt)} · {utc(d.round.updatedAt)}</span>} />
            <Stat label="Signers" value={<Bitmap bitmap={d.round.signerBitmap || d.observations.reduce((a, o) => a | (1 << o.reporterIndex), 0)} />} sub={`${d.observations.length} ML-DSA-87 observations`} />
            <Stat label="transmit() calldata" value={<span className="mono">{d.calldataBytes ? fmtBytes(d.calldataBytes) : "—"}</span>} sub={d.gasUsed ? `${Number(d.gasUsed).toLocaleString()} gas` : "gas —"} />
            <Stat label="Transaction" value={<TxLink hash={d.txHash} demo={demo} />} sub={<span className="mono">{short(d.aggregator, 4)}</span>} />
          </div>

          <section className={`verify-banner ${!done ? "running" : okCount === d.observations.length && d.observations.length ? "ok" : "bad"}`}>
            <div className="vb-main">
              <div className="vb-icon">{!done ? <span className="spinner big" /> : okCount === d.observations.length && d.observations.length ? I.shield : I.cross}</div>
              <div>
                <div className="vb-title">
                  {!done
                    ? `Re-verifying ${d.observations.length} × ML-DSA-87 in your browser…`
                    : okCount === d.observations.length && d.observations.length
                      ? `${okCount} / ${d.observations.length} signatures VERIFIED in your browser`
                      : `${okCount} / ${d.observations.length} verified — ${d.observations.length - okCount} FORGED`}
                </div>
                <div className="vb-sub">
                  {done && <>Total {totalMs.current.toFixed(1)} ms with <span className="mono">@qorechain/pqc</span> · same check the chain ran in <span className="mono">pqcVerify {short(PQC_VERIFY, 3)}</span>.</>}
                  {!done && <>Fetching nothing from us: keys from the chain, bytes from calldata, math in your CPU.</>}
                  {median !== null && done && (median === d.round.price ? <> Median of observations = on-chain price ✓</> : <> Median mismatch ⚠</>)}
                </div>
              </div>
            </div>
            <div className="vb-actions">
              <span className="muted small">Tamper test:</span>
              <div className="seg seg-sm">
                <button className={tamper === "none" ? "on" : ""} onClick={() => setTamper("none")}>original</button>
                <button className={tamper === "price" ? "on" : ""} onClick={() => setTamper("price")}>flip 1 bit of price</button>
                <button className={tamper === "sig" ? "on" : ""} onClick={() => setTamper("sig")}>flip 1 bit of sig</button>
              </div>
              <button className="btn btn-sm" onClick={() => setRunId((x) => x + 1)}>↻ verify again</button>
            </div>
          </section>

          {d.note && <div className="note">{d.note}</div>}

          <div className="obs-list">
            {d.observations.map((o, i) => <ObsCard key={i} o={o} v={vs[i]} tamper={tamper} />)}
          </div>
        </>
      )}
      <p className="fine">Want the full picture? See <Link to="/reporters">who the reporters are</Link> or what happens to a <Link to="/qday">classical oracle on Q-Day</Link>.</p>
    </div>
  );
}

function ObsCard({ o, v, tamper }: { o: Observation; v?: VState; tamper: Tamper }) {
  const [open, setOpen] = useState(false);
  const sigLen = bytesLen(o.signature);
  const keyLen = o.key ? bytesLen(o.key.pubkey) : 0;
  const parts = splitMessage(o.message);
  const match = o.contractMessage == null ? null : o.contractMessage.toLowerCase() === o.message.toLowerCase();
  const status = v?.status ?? "pending";
  return (
    <article className={`obs obs-${status}`}>
      <div className="obs-head">
        <div className="obs-id">
          <span className="rbadge">R{o.reporterIndex}</span>
          <div>
            <Hash value={o.reporter} n={5} />
            <div className="mono dim small">observed {utc(Number(o.observedAt))}</div>
          </div>
        </div>
        <div className="obs-price mono">{fmtPrice(o.price)}</div>
        <div className="obs-status">
          {status === "pending" && <Chip>queued</Chip>}
          {status === "running" && <Chip tone="warn" icon={<span className="spinner" />}>verifying…</Chip>}
          {status === "ok" && <VerifiedChip big />}
          {status === "bad" && <ForgedChip big label={tamper === "none" ? "FORGED" : "FORGED · tampered"} />}
          {status === "nokey" && <ForgedChip big label="NO VALID PQ KEY" />}
          {v?.ms !== undefined && <span className="mono dim small">{v.ms.toFixed(1)} ms</span>}
        </div>
      </div>
      <div className="obs-body">
        <div className="obs-sizes">
          <ByteBar label="signature" bytes={sigLen} max={ML_DSA_87.sigBytes} tone={sigLen === ML_DSA_87.sigBytes ? "ok" : "bad"} />
          <ByteBar label="public key (pqcKeyStatus)" bytes={keyLen} max={ML_DSA_87.sigBytes} tone={keyLen === ML_DSA_87.pubkeyBytes ? "violet" : "bad"} />
          <ByteBar label="signed message" bytes={bytesLen(o.message)} max={ML_DSA_87.sigBytes} tone="info" />
        </div>
        <div className="obs-key">
          <div className="chips">
            <Chip tone={o.key?.registered ? "ok" : "bad"}>{o.key?.registered ? "key registered" : "no key"}</Chip>
            <Chip tone={o.key?.algorithmId === 1 ? "ok" : "bad"}>alg {o.key?.algorithmId ?? "—"} · ML-DSA-87</Chip>
            <Chip tone={o.key?.possessionProven ? "ok" : "bad"}>possession {o.key?.possessionProven ? "proven" : "unproven"}</Chip>
            {match !== null && <Chip tone={match ? "ok" : "bad"}>{match ? "bytes = contract.observationMessage()" : "message ≠ contract"}</Chip>}
          </div>
          <button className="link-btn" onClick={() => setOpen(!open)}>{open ? "hide bytes ▲" : "show signed bytes, signature & key ▼"}</button>
        </div>
      </div>
      {open && (
        <div className="obs-bytes">
          <div className="lbl">Signed message · {bytesLen(o.message)} B · <span className="muted">abi.encodePacked(...)</span></div>
          <div className="msg-hex mono">
            {parts.map((p) => (
              <span key={p.name} className={`seg-${p.name}`} title={`${p.name} · ${p.bytes} B · ${p.note}`}>{p.hex}</span>
            ))}
          </div>
          <div className="msg-legend">
            {parts.map((p) => <span key={p.name} className={`legend seg-${p.name}`}><i />{p.name} <span className="dim">{p.bytes}B</span></span>)}
          </div>
          <div className="lbl">Signature · {fmtBytes(sigLen)}</div>
          <HexBlock hex={o.signature} />
          {o.key && <><div className="lbl">Public key from <span className="mono">pqcKeyStatus({short(o.reporter, 4)})</span> · {fmtBytes(keyLen)}</div><HexBlock hex={o.key.pubkey} /></>}
        </div>
      )}
    </article>
  );
}

function HexBlock({ hex }: { hex: Hex }) {
  const [full, setFull] = useState(false);
  const body = hex.slice(2);
  return (
    <div className="hexblock mono">
      {full ? body : `${body.slice(0, 384)}…`}
      <button className="link-btn" onClick={() => setFull(!full)}>{full ? "collapse" : `show all ${body.length / 2} bytes`}</button>
    </div>
  );
}

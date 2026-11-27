import { useState, type ReactNode } from "react";
import { txUrl } from "../config";
import { fmtBytes, short } from "../lib/format";

export type Tone = "ok" | "bad" | "warn" | "info" | "muted" | "violet";

export function Chip({ tone = "muted", icon, children, title, big }: { tone?: Tone; icon?: ReactNode; children: ReactNode; title?: string; big?: boolean }) {
  return (
    <span className={`chip chip-${tone}${big ? " chip-big" : ""}`} title={title}>
      {icon && <span className="chip-ico" aria-hidden>{icon}</span>}
      {children}
    </span>
  );
}

export const I = {
  check: (
    <svg viewBox="0 0 16 16" width="1em" height="1em"><path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ),
  cross: (
    <svg viewBox="0 0 16 16" width="1em" height="1em"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" /></svg>
  ),
  shield: (
    <svg viewBox="0 0 16 16" width="1em" height="1em"><path d="M8 1.5l5.5 2v4.2c0 3.3-2.3 5.7-5.5 6.8-3.2-1.1-5.5-3.5-5.5-6.8V3.5z" fill="none" stroke="currentColor" strokeWidth="1.6" /><path d="M5.3 8l1.9 1.9L10.9 6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
  ),
  bolt: (
    <svg viewBox="0 0 16 16" width="1em" height="1em"><path d="M9 1L3 9h4l-1 6 6-8H8z" fill="currentColor" /></svg>
  ),
  dot: <span className="pulse-dot" />,
  ext: (
    <svg viewBox="0 0 16 16" width="0.85em" height="0.85em"><path d="M6 3H3v10h10v-3M9 2h5v5M14 2L7.5 8.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
  ),
  copy: (
    <svg viewBox="0 0 16 16" width="1em" height="1em"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M11 3.5V3a1 1 0 00-1-1H3a1 1 0 00-1 1v7a1 1 0 001 1h.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
  ),
};

export const VerifiedChip = ({ big }: { big?: boolean }) => <Chip tone="ok" icon={I.check} big={big}>VERIFIED · ML-DSA-87</Chip>;
export const ForgedChip = ({ big, label = "FORGED" }: { big?: boolean; label?: string }) => <Chip tone="bad" icon={I.cross} big={big}>{label}</Chip>;
export const RejectedChip = ({ big, reason }: { big?: boolean; reason?: string }) => (
  <Chip tone="info" icon={I.shield} big={big} title={reason}>REJECTED{reason ? ` · ${reason}` : ""}</Chip>
);

export function Copy({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      className="icon-btn"
      aria-label="Copy"
      title="Copy"
      onClick={(e) => {
        e.preventDefault();
        navigator.clipboard?.writeText(text).then(() => { setOk(true); setTimeout(() => setOk(false), 1200); });
      }}
    >
      {ok ? I.check : I.copy}
    </button>
  );
}

export function Hash({ value, n = 6, href, copy = true, full }: { value: string; n?: number; href?: string; copy?: boolean; full?: boolean }) {
  const txt = full ? value : short(value, n);
  return (
    <span className="hash">
      {href ? <a href={href} target="_blank" rel="noreferrer" title={value}>{txt} {I.ext}</a> : <span title={value}>{txt}</span>}
      {copy && <Copy text={value} />}
    </span>
  );
}

export function TxLink({ hash, demo }: { hash?: string; demo?: boolean }) {
  if (!hash) return <span className="muted">—</span>;
  if (demo) return <span className="hash" title="Demo data — not on chain"><span>{short(hash, 5)}</span><span className="tag">demo</span></span>;
  return <Hash value={hash} n={5} href={txUrl(hash)} />;
}

/** Which reporters signed this round: one cell per reporter index. */
export function Bitmap({ bitmap, n = 5, label = "R" }: { bitmap: number; n?: number; label?: string }) {
  const count = Array.from({ length: n }, (_, i) => (bitmap >> i) & 1).reduce((a, b) => a + b, 0);
  return (
    <span className="bitmap" title={`${count} of ${n} reporters signed`}>
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className={`bit ${(bitmap >> i) & 1 ? "on" : ""}`}>{label}{i}</span>
      ))}
    </span>
  );
}

export function Panel({ title, kicker, right, children, className = "", id }: { title?: ReactNode; kicker?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section className={`panel ${className}`} id={id}>
      {(title || right || kicker) && (
        <header className="panel-head">
          <div>
            {kicker && <div className="kicker">{kicker}</div>}
            {title && <h2>{title}</h2>}
          </div>
          {right && <div className="panel-right">{right}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Stat({ label, value, sub, tone }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: Tone }) {
  return (
    <div className={`stat ${tone ? `stat-${tone}` : ""}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}

/** Proportional byte-size bar: the visual weight of post-quantum material. */
export function ByteBar({ label, bytes, max, tone = "info", note }: { label: ReactNode; bytes: number; max: number; tone?: Tone; note?: ReactNode }) {
  const pct = Math.max(0.6, (bytes / max) * 100);
  return (
    <div className={`bytebar bytebar-${tone}`}>
      <div className="bytebar-top">
        <span className="bytebar-label">{label}</span>
        <span className="bytebar-num mono">{fmtBytes(bytes)}</span>
      </div>
      <div className="bytebar-track"><div className="bytebar-fill" style={{ width: `${pct}%` }} /></div>
      {note && <div className="bytebar-note">{note}</div>}
    </div>
  );
}

export function Sparkline({ points, tone = "info", log = false, height = 64 }: { points: number[]; tone?: Tone; log?: boolean; height?: number }) {
  if (points.length < 2) return <div className="spark-empty muted">not enough rounds yet</div>;
  const ys = points.map((p) => (log ? Math.log10(Math.max(p, 1e-9)) : p));
  const min = Math.min(...ys), max = Math.max(...ys);
  const span = max - min || Math.abs(max) * 0.01 || 1;
  const W = 300;
  const pts = ys.map((y, i) => [(i / (ys.length - 1)) * W, height - 4 - ((y - min) / span) * (height - 8)]);
  const d = pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
  const last = pts[pts.length - 1];
  return (
    <svg className={`spark spark-${tone}`} viewBox={`0 0 ${W} ${height}`} preserveAspectRatio="none" role="img" aria-label="price history">
      <path d={`${d}L${W},${height}L0,${height}Z`} className="spark-area" />
      <path d={d} className="spark-line" vectorEffect="non-scaling-stroke" />
      <circle cx={last[0]} cy={last[1]} r="3.5" className="spark-dot" />
    </svg>
  );
}

export function Loading({ what = "Reading chain" }: { what?: string }) {
  return <div className="loading"><span className="spinner" /> {what}…</div>;
}
export function ErrorBox({ error }: { error: string }) {
  return <div className="errorbox"><strong>{/not found|no rounds|does not exist/i.test(error) ? "Nothing here yet" : "Couldn't read the chain"}</strong><span className="mono">{error}</span></div>;
}
export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

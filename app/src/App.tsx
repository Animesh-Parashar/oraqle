import { useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { abiSource } from "./abi";
import { RPC_URL } from "./config";
import { useSource } from "./data";
import { DEPLOYMENTS } from "./deployments";
import { usePoll } from "./lib/poll";
import Feeds from "./pages/Feeds";
import Home from "./pages/Home";
import QDay from "./pages/QDay";
import Reporters from "./pages/Reporters";
import Round from "./pages/Round";
import Vault from "./pages/Vault";

const NAV = [
  ["/feeds", "Feeds"],
  ["/round", "Round Inspector"],
  ["/reporters", "Reporters"],
  ["/qday", "Q-Day Lab"],
  ["/vault", "Vault"],
] as const;

function useTheme() {
  const [theme, setTheme] = useState<string>(() => document.documentElement.dataset.theme || "dark");
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("oraqle-theme", theme); } catch { /* ignore */ }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))] as const;
}

function modeHref(demo: boolean) {
  const u = new URL(window.location.href);
  u.searchParams.set("demo", demo ? "1" : "0");
  return u.toString();
}

export default function App({ canGoLive }: { canGoLive: boolean }) {
  const src = useSource();
  const [theme, toggle] = useTheme();
  const loc = useLocation();
  const meta = usePoll(() => src.meta(), [src], 8000);
  useEffect(() => { window.scrollTo(0, 0); }, [loc.pathname]);
  const demo = src.mode === "demo";

  return (
    <div className="shell">
      <div className="grid-bg" aria-hidden />
      <header className="topbar">
        <NavLink to="/" className="brand" aria-label="Oraqle home">
          <svg viewBox="0 0 32 32" width="28" height="28" aria-hidden>
            <circle cx="15" cy="15" r="9" fill="none" stroke="currentColor" strokeWidth="3" />
            <path d="M21 21l6.5 6.5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            <circle cx="15" cy="15" r="2.4" fill="currentColor" />
          </svg>
          <span>ORAQLE</span>
        </NavLink>
        <nav className="nav">
          {NAV.map(([to, label]) => (
            <NavLink key={to} to={to} className={({ isActive }) => (isActive ? "active" : "")}>{label}</NavLink>
          ))}
        </nav>
        <div className="top-right">
          {demo ? (
            <a className="mode mode-demo" href={canGoLive ? modeHref(false) : undefined} title={canGoLive ? "Switch to live chain data" : "Contracts not deployed yet — showing demo data"}>
              <span className="mode-dot" /> DEMO DATA
            </a>
          ) : (
            <a className="mode mode-live" href={modeHref(true)} title="Live: qorechain-diana EVM (chain 9800). Click for demo data.">
              <span className="mode-dot" /> LIVE · diana{meta.data?.latestBlock ? <span className="mono"> #{meta.data.latestBlock.toString()}</span> : null}
            </a>
          )}
          <button className="icon-btn theme-btn" onClick={toggle} aria-label="Toggle theme" title="Toggle light/dark">
            {theme === "dark" ? "☀" : "☾"}
          </button>
        </div>
      </header>

      <main className="main">
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/feeds" element={<Feeds />} />
          <Route path="/round" element={<Round />} />
          <Route path="/round/:feed/:roundId" element={<Round />} />
          <Route path="/reporters" element={<Reporters />} />
          <Route path="/qday" element={<QDay />} />
          <Route path="/vault" element={<Vault />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>

      <footer className="footer">
        <div>
          <strong>Oraqle</strong> — price feeds a quantum computer can't forge. Built for QoreChain “Build Before Q-Day”. Apache-2.0.
        </div>
        <div className="mono muted footer-meta">
          {demo ? "source: in-browser demo data (real ML-DSA-87 crypto, simulated chain)" : `source: ${RPC_URL} · chain 9800 · deployments: ${DEPLOYMENTS.source} · ABI: ${abiSource.OraqleAggregator}`}
          {meta.data?.scannedFrom != null && ` · events from block ${meta.data.scannedFrom}`}
        </div>
      </footer>
    </div>
  );
}

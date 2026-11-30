import { Link } from "react-router-dom";
import { ByteBar, Bitmap, Chip, I, Panel, VerifiedChip } from "../components/ui";
import { Lattice } from "../components/Lattice";
import { ECDSA, ML_DSA_87, PQC_KEY_STATUS, PQC_VERIFY } from "../config";
import { useSource } from "../data";
import { ago, fmtPrice, short } from "../lib/format";
import { usePoll } from "../lib/poll";

export default function Home() {
  const src = useSource();
  const feeds = usePoll(() => src.feeds(), [src]);
  const meta = usePoll(() => src.meta(), [src], 15000);
  const m = meta.data;

  return (
    <div className="page home">
      <section className="hero">
        <Lattice className="hero-lattice" />
        <div className="hero-inner">
          <div className="kicker">QoreChain · post-quantum oracle network</div>
          <h1>
            Price feeds a quantum computer <span className="grad">can't forge.</span>
          </h1>
          <ol className="hero-lines">
            <li><span className="ln">01</span><span><b>Oracles are where DeFi gets drained.</b> Forge the price, and every vault that trusts it pays out.</span></li>
            <li><span className="ln">02</span><span><b>Every major oracle signs with classical ECDSA / EdDSA</b>, and a quantum computer recovers those keys from public signatures on Q-Day.</span></li>
            <li><span className="ln">03</span><span><b>Oraqle reports are ML-DSA-87</b>, k-of-n verified on chain by QoreChain's <code>pqcVerify</code> precompile against keys from the chain's own PQ key registry and governed by a PQ council with <b>no classical owner</b>.</span></li>
          </ol>
          <div className="cta">
            <Link className="btn btn-primary" to="/qday">{I.bolt} Run the Q-Day drill</Link>
            <Link className="btn" to="/round">Verify a round in your browser →</Link>
          </div>
        </div>
      </section>

      <div className="ticker-row">
        {(feeds.data ?? [null, null]).map((f, i) => (
          <Link key={f?.key ?? i} to={f?.latest ? `/round/${f.key.replace("/", "-")}/${f.latest.roundId}` : "/feeds"} className="ticker card-link">
            <div className="ticker-top">
              <span className="ticker-pair">{f?.key ?? (i ? "BTC/USD" : "ETH/USD")}</span>
              {f?.latest ? <VerifiedChip /> : <Chip>awaiting first round</Chip>}
            </div>
            <div className="ticker-price mono">{fmtPrice(f?.latest?.price)}</div>
            <div className="ticker-meta">
              {f?.latest ? (
                <>
                  <span className="mono">round #{f.latest.roundId.toString()}</span>
                  <Bitmap bitmap={f.latest.signerBitmap} n={m?.reportersCount || 5} />
                  <span className="muted">{ago(f.latest.updatedAt)}</span>
                </>
              ) : (
                <span className="muted">{feeds.loading ? "reading chain…" : "no rounds yet"}</span>
              )}
            </div>
          </Link>
        ))}
      </div>

      <Panel kicker="How a round is accepted" title="Five checks, all on chain, no trusted relayer" className="flow-panel">
        <ol className="flow">
          <li>
            <span className="flow-n">1</span>
            <div><b>Reporters observe</b><p>{m?.reportersCount ?? 5} independent reporters each take the median of 3 public exchanges and sign the exact observation bytes with <b>ML-DSA-87</b>.</p></div>
          </li>
          <li>
            <span className="flow-n">2</span>
            <div><b>Anyone transmits</b><p>A permissionless transmitter bundles ≥ {m?.threshold ?? 3} signed observations into one <code>transmit()</code> call. It can't alter a single byte.</p></div>
          </li>
          <li>
            <span className="flow-n">3</span>
            <div><b>Key from the chain</b><p>For each reporter the contract reads <code>pqcKeyStatus</code> <span className="mono dim">{short(PQC_KEY_STATUS, 4)}</span>: registered, algorithm 1, possession proven, 2,592 B.</p></div>
          </li>
          <li>
            <span className="flow-n">4</span>
            <div><b>Lattice signature check</b><p><code>pqcVerify</code> <span className="mono dim">{short(PQC_VERIFY, 4)}</span> verifies every 4,627-B signature natively. One bad byte ⇒ <code>BadSignature</code>.</p></div>
          </li>
          <li>
            <span className="flow-n">5</span>
            <div><b>Median + circuit breaker</b><p>Median price stored; jumps above <code>maxJumpBps</code> need a supermajority of {m?.superThreshold ?? 4}. Vaults read it via <code>latestRound()</code>.</p></div>
          </li>
        </ol>
      </Panel>

      <div className="two-col">
        <Panel kicker="The price of quantum safety" title="Byte weight per report">
          <div className="bytebars">
            <ByteBar label={<>Signature · <b>ML-DSA-87</b></>} bytes={ML_DSA_87.sigBytes} max={ML_DSA_87.sigBytes} tone="ok" note="FIPS-204 · NIST category 5 · lattice (Module-LWE)" />
            <ByteBar label={<>Signature · ECDSA secp256k1</>} bytes={ECDSA.sigBytes} max={ML_DSA_87.sigBytes} tone="bad" note="broken by Shor's algorithm" />
            <ByteBar label={<>Public key · <b>ML-DSA-87</b></>} bytes={ML_DSA_87.pubkeyBytes} max={ML_DSA_87.sigBytes} tone="ok" note="stored once in QoreChain's PQ key registry" />
            <ByteBar label={<>Public key · ECDSA secp256k1</>} bytes={ECDSA.pubkeyBytes} max={ML_DSA_87.sigBytes} tone="bad" />
          </div>
          <p className="fine">A 3-of-5 round carries ≈ 14 KB of signatures. That is affordable only because QoreChain verifies ML-DSA natively in a precompile.</p>
        </Panel>
        <Panel kicker="Governance" title="No classical owner. Anywhere.">
          <div className="gov">
            <div className="gov-big">
              <span className="mono">{m?.councilThreshold ?? 2}</span><span className="of">of</span><span className="mono">{m?.councilSize || 3}</span>
            </div>
            <div>
              <p>Adding a reporter, changing thresholds, pausing: every sensitive action requires a threshold of <b>ML-DSA-87 council signatures</b>, verified by the same precompile, bound to a nonce.</p>
              <div className="chips">
                <Chip tone="ok" icon={I.shield}>owner(): none</Chip>
                <Chip tone="violet">gov nonce {m?.govNonce?.toString() ?? "-"}</Chip>
                <Chip tone={m?.paused ? "bad" : "ok"}>{m?.paused ? "PAUSED" : "active"}</Chip>
              </div>
            </div>
          </div>
        </Panel>
      </div>
    </div>
  );
}

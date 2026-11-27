import { Link } from "react-router-dom";
import { Bitmap, Chip, Empty, ErrorBox, Loading, Panel, Sparkline, TxLink, VerifiedChip } from "../components/ui";
import { PRICE_DECIMALS } from "../config";
import { useSource } from "../data";
import { ago, bitmapIndexes, fmtPrice, short, utc } from "../lib/format";
import { usePoll } from "../lib/poll";

export default function Feeds() {
  const src = useSource();
  const feeds = usePoll(() => src.feeds(), [src]);
  const meta = usePoll(() => src.meta(), [src], 15000);
  const n = meta.data?.reportersCount || 5;
  const demo = src.mode === "demo";

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="kicker">Live from OraqleAggregator</div>
          <h1>Feeds</h1>
          <p className="lede">Every price below was accepted only after ≥ {meta.data?.threshold ?? 3} reporters' ML-DSA-87 signatures passed QoreChain's <code>pqcVerify</code> precompile. Click any round to re-verify it yourself.</p>
        </div>
      </div>
      {feeds.error && <ErrorBox error={feeds.error} />}
      {!feeds.data && feeds.loading && <Loading what="Scanning RoundFinalized events" />}
      <div className="feeds-grid">
        {feeds.data?.map((f) => {
          const hist = f.history.slice(0, 60);
          const prev = hist[1]?.price;
          const delta = f.latest && prev ? (Number(f.latest.price - prev) / Number(prev)) * 100 : null;
          const slug = f.key.replace("/", "-");
          return (
            <Panel key={f.key} className="feed-card"
              kicker={<span className="mono">feedId {short(f.feedId, 4)}</span>}
              title={f.key}
              right={f.latest ? <VerifiedChip /> : <Chip>no rounds</Chip>}>
              {f.latest ? (
                <>
                  <div className="feed-price">
                    <span className="mono big-num">{fmtPrice(f.latest.price)}</span>
                    {delta !== null && <span className={`delta ${delta >= 0 ? "up" : "down"}`}>{delta >= 0 ? "▲" : "▼"} {Math.abs(delta).toFixed(3)}%</span>}
                  </div>
                  <Sparkline points={[...hist].reverse().map((r) => Number(r.price) / 10 ** PRICE_DECIMALS)} tone="ok" />
                  <div className="feed-facts">
                    <div><span className="lbl">Round</span><span className="mono">#{f.latest.roundId.toString()}</span></div>
                    <div><span className="lbl">Updated</span><span title={utc(f.latest.updatedAt)}>{ago(f.latest.updatedAt)}</span></div>
                    <div><span className="lbl">Signers</span><Bitmap bitmap={f.latest.signerBitmap} n={n} /></div>
                    <div><span className="lbl">Tx</span><TxLink hash={f.latest.txHash} demo={demo} /></div>
                  </div>
                  <div className="row-actions">
                    <Link className="btn btn-sm btn-primary" to={`/round/${slug}/${f.latest.roundId}`}>Inspect & re-verify round #{f.latest.roundId.toString()} →</Link>
                  </div>
                </>
              ) : (
                <Empty>No round has been finalized for {f.key} yet. Start the transmitter (<code>oraqle up</code>) to publish one.</Empty>
              )}
            </Panel>
          );
        })}
      </div>

      {feeds.data?.map((f) => (
        <Panel key={f.key + "h"} kicker="Round history" title={`${f.key} · last ${Math.min(f.history.length, 25)} rounds`}>
          {f.history.length === 0 ? <Empty>No rounds in scanned range.</Empty> : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr><th>Round</th><th className="num">Median price</th><th>Signed by</th><th className="hide-sm">k / n</th><th className="hide-sm">Finalized</th><th>Tx</th><th /></tr>
                </thead>
                <tbody>
                  {f.history.slice(0, 25).map((r) => (
                    <tr key={r.roundId.toString()}>
                      <td className="mono">#{r.roundId.toString()}</td>
                      <td className="num mono">{fmtPrice(r.price)}</td>
                      <td><Bitmap bitmap={r.signerBitmap} n={n} /></td>
                      <td className="hide-sm mono">{bitmapIndexes(r.signerBitmap).length}/{n}</td>
                      <td className="hide-sm muted" title={utc(r.updatedAt)}>{ago(r.updatedAt)}</td>
                      <td><TxLink hash={r.txHash} demo={demo} /></td>
                      <td><Link className="link-arrow" to={`/round/${f.key.replace("/", "-")}/${r.roundId}`}>inspect →</Link></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      ))}
    </div>
  );
}

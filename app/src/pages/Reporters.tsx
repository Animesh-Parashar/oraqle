import { Chip, Empty, ErrorBox, Hash, I, Loading, Panel, Stat } from "../components/ui";
import { ML_DSA_87, PQC_KEY_STATUS } from "../config";
import { useSource } from "../data";
import type { Member } from "../data/types";
import { ago, bytesLen, short } from "../lib/format";
import { usePoll } from "../lib/poll";

function KeyChips({ m }: { m: Member }) {
  const k = m.key;
  if (!k || !k.registered) return <Chip tone="bad" icon={I.cross}>NO PQ KEY</Chip>;
  const good = k.algorithmId === 1 && k.possessionProven && bytesLen(k.pubkey) === ML_DSA_87.pubkeyBytes;
  return (
    <div className="chips">
      <Chip tone={good ? "ok" : "warn"} icon={good ? I.check : undefined}>{k.algorithmId === 1 ? "ML-DSA-87" : `alg ${k.algorithmId}`}</Chip>
      <Chip tone={k.possessionProven ? "ok" : "warn"}>{k.possessionProven ? "possession proven" : "possession unproven"}</Chip>
      <Chip tone="violet" title="public key size">{bytesLen(k.pubkey).toLocaleString()} B key</Chip>
    </div>
  );
}

function MemberCard({ m, role, maxObs }: { m: Member; role: "R" | "C"; maxObs: number }) {
  return (
    <article className="member">
      <div className="member-head">
        <span className={`rbadge ${role === "C" ? "rbadge-c" : ""}`}>{role}{m.index}</span>
        <div className="member-addrs">
          <Hash value={m.address} n={6} />
          <span className="mono dim small" title={m.qor1}>{short(m.qor1, 8)}</span>
        </div>
        {m.label && <Chip>{m.label}</Chip>}
      </div>
      <KeyChips m={m} />
      <div className="member-facts">
        <div><span className="lbl">Key fingerprint</span><span className="mono fp">{m.fingerprint ? `${m.fingerprint.slice(0, 18)}…` : "—"}</span></div>
        {role === "R" && (
          <>
            <div><span className="lbl">Observations accepted</span><span className="mono">{m.observations.toLocaleString()}</span></div>
            <div><span className="lbl">Last seen</span><span>{ago(m.lastSeen)}</span></div>
            <div className="part"><div className="part-fill" style={{ width: `${maxObs ? (m.observations / maxObs) * 100 : 0}%` }} /></div>
          </>
        )}
      </div>
    </article>
  );
}

export default function Reporters() {
  const src = useSource();
  const members = usePoll(() => src.members(), [src], 20000);
  const meta = usePoll(() => src.meta(), [src], 20000);
  const reps = members.data?.reporters ?? [];
  const council = members.data?.council ?? [];
  const maxObs = Math.max(1, ...reps.map((r) => r.observations));
  const m = meta.data;
  const verified = reps.filter((r) => r.key?.registered && r.key.possessionProven && r.key.algorithmId === 1).length;

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="kicker">Identity comes from the chain, not from us</div>
          <h1>Reporters & Council</h1>
          <p className="lede">Each member's ML-DSA-87 public key is read live from QoreChain's native PQ key registry via <code>pqcKeyStatus</code> (<span className="mono">{short(PQC_KEY_STATUS, 4)}</span>). The aggregator stores <b>no keys of its own</b> — rotate a key on chain and Oraqle follows.</p>
        </div>
      </div>
      <div className="stats-row">
        <Stat label="Reporters" value={<span className="mono">{m?.reportersCount ?? "—"}</span>} sub={`${verified} with proven ML-DSA-87 keys`} tone="ok" />
        <Stat label="Quorum" value={<span className="mono">{m?.threshold ?? "—"} of {m?.reportersCount ?? "—"}</span>} sub="min observations / round" />
        <Stat label="Supermajority" value={<span className="mono">{m?.superThreshold ?? "—"}</span>} sub="required for big price jumps" />
        <Stat label="Council" value={<span className="mono">{m?.councilThreshold ?? "—"} of {m?.councilSize || "—"}</span>} sub="ML-DSA-87 multisig · no owner" tone="violet" />
      </div>
      {members.error && <ErrorBox error={members.error} />}
      {!members.data && members.loading && <Loading what="Reading pqcKeyStatus for each member" />}
      <Panel kicker="Signers of price observations" title="Reporters">
        {members.data && !reps.length ? <Empty>No reporters found on the aggregator.</Empty> : (
          <div className="member-grid">{reps.map((r) => <MemberCard key={r.address} m={r} role="R" maxObs={maxObs} />)}</div>
        )}
      </Panel>
      <Panel kicker="Governance: add/remove reporters, thresholds, feeds, pause" title="PQ Council" right={<Chip tone="ok" icon={I.shield}>no classical owner</Chip>}>
        {members.data && !council.length ? <Empty>No council found.</Empty> : (
          <div className="member-grid">{council.map((c) => <MemberCard key={c.address} m={c} role="C" maxObs={1} />)}</div>
        )}
        <p className="fine">Governance message: <code>"ORAQLE:gov:v1" ‖ chainid ‖ aggregator ‖ govNonce ‖ keccak(actionType, params)</code> — each council signature is checked by <code>pqcVerify</code>; the nonce ({m?.govNonce?.toString() ?? "—"}) kills replays.</p>
      </Panel>
    </div>
  );
}

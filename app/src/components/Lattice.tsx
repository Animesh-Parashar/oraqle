import { useMemo } from "react";

/** Decorative lattice: a skewed integer lattice with a few highlighted short vectors. */
export function Lattice({ className = "" }: { className?: string }) {
  const { pts, edges, hot } = useMemo(() => {
    const pts: [number, number][] = [];
    const b1 = [56, 9], b2 = [17, 47];
    for (let i = -4; i < 18; i++) for (let j = -2; j < 12; j++) {
      const x = i * b1[0] + j * b2[0] - 60, y = i * b1[1] + j * b2[1] - 120;
      if (x > -40 && x < 840 && y > -40 && y < 440) pts.push([x, y]);
    }
    const edges: [number, number, number, number][] = [];
    for (const [x, y] of pts) {
      edges.push([x, y, x + b1[0], y + b1[1]]);
      edges.push([x, y, x + b2[0], y + b2[1]]);
    }
    const hot = pts.filter((_, i) => i % 23 === 7);
    return { pts, edges, hot };
  }, []);
  return (
    <svg className={`lattice ${className}`} viewBox="0 0 800 400" preserveAspectRatio="xMidYMid slice" aria-hidden>
      <g className="lat-edges">{edges.map(([a, b, c, d], i) => <line key={i} x1={a} y1={b} x2={c} y2={d} />)}</g>
      <g className="lat-pts">{pts.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="1.6" />)}</g>
      <g className="lat-hot">{hot.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="3.2" style={{ animationDelay: `${(i * 0.37) % 3}s` }} />)}</g>
    </svg>
  );
}

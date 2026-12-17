import { fmt } from "@/components/format";
import type { TilePreview } from "@/lib/dashboard/previews";

/** Drawing box of a preview; line and bar shapes stretch to the tile. */
const W = 100;
const H = 40;
const PAD = 5;

type Series = (number | null)[];

function bounds(series: Series[], fromZero: boolean): [number, number] {
  const vals = series.flat().filter((v): v is number => v !== null && Number.isFinite(v));
  if (vals.length === 0) return [0, 1];
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (fromZero) {
    lo = Math.min(0, lo);
    hi = Math.max(0, hi);
  }
  return hi === lo ? [lo - 1, hi + 1] : [lo, hi];
}

const y = (v: number, [lo, hi]: [number, number]) => H - PAD - ((v - lo) / (hi - lo)) * (H - 2 * PAD);

/** One polyline per series; gaps (no data) break the line. */
function Lines({ series, area }: { series: Series[]; area: boolean }) {
  const b = bounds(series, area);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      {series.map((s, i) => {
        const step = s.length > 1 ? (W - 2 * PAD) / (s.length - 1) : 0;
        const pts = s.map((v, j) => (v === null ? null : `${(PAD + j * step).toFixed(2)},${y(v, b).toFixed(2)}`)).filter(Boolean) as string[];
        if (pts.length === 0) return null;
        const line = pts.length === 1 ? [`${PAD},${pts[0].split(",")[1]}`, `${W - PAD},${pts[0].split(",")[1]}`] : pts;
        return (
          <g key={i} className={`mc-s${i}`}>
            {area && i === 0 && <polygon className="mc-area" points={`${line[0].split(",")[0]},${H - PAD} ${line.join(" ")} ${line[line.length - 1].split(",")[0]},${H - PAD}`} />}
            <polyline className="mc-line" points={line.join(" ")} />
          </g>
        );
      })}
    </svg>
  );
}

/** Columns of the first series, or stacked columns of all series. */
function Bars({ series, stacked }: { series: Series[]; stacked: boolean }) {
  const n = series[0].length;
  const totals = series[0].map((_, j) => series.reduce((sum, s) => sum + Math.max(0, s[j] ?? 0), 0));
  const b: [number, number] = stacked ? [0, Math.max(1, ...totals)] : bounds([series[0]], true);
  const slot = (W - 2 * PAD) / n;
  const bw = Math.max(1, slot * 0.54);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      <line className="mc-axis" x1={PAD} y1={H - PAD} x2={W - PAD} y2={H - PAD} />
      {series[0].map((_, j) => {
        const x = PAD + j * slot + (slot - bw) / 2;
        if (!stacked) {
          const v = series[0][j];
          if (v === null) return null;
          const top = Math.min(y(v, b), y(0, b));
          return <rect key={j} className="mc-s0 mc-bar" x={x} y={top} width={bw} height={Math.max(0.6, Math.abs(y(v, b) - y(0, b)))} rx={1.2} />;
        }
        let base = 0;
        return (
          <g key={j}>
            {series.map((s, i) => {
              const v = Math.max(0, s[j] ?? 0);
              const r = <rect key={i} className={`mc-s${i} mc-bar`} x={x} y={y(base + v, b)} width={bw} height={Math.max(0, y(base, b) - y(base + v, b))} />;
              base += v;
              return r;
            })}
          </g>
        );
      })}
    </svg>
  );
}

/** Horizontal bars of the first series (top entries), like a ranking. */
function HBars({ series }: { series: Series[] }) {
  const vals = series[0].slice(0, 6);
  const max = Math.max(1, ...vals.map((v) => Math.abs(v ?? 0)));
  const slot = (H - 2 * PAD) / vals.length;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      {vals.map((v, j) => (
        <rect key={j} className="mc-s0 mc-bar" x={PAD} y={PAD + j * slot + slot * 0.22} width={Math.max(0.6, (Math.abs(v ?? 0) / max) * (W - 2 * PAD))} height={slot * 0.56} rx={1.1} />
      ))}
    </svg>
  );
}

/** A donut of the first series (at most six parts), kept round. */
function Pie({ series }: { series: Series[] }) {
  const vals = series[0].slice(0, 6).map((v) => Math.max(0, v ?? 0));
  const sum = vals.reduce((a, v) => a + v, 0);
  if (sum <= 0) return <Rows series={series} />;
  const r = 15;
  const c = 2 * Math.PI * r;
  let at = 0;
  return (
    <svg viewBox="0 0 40 40" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      {vals.map((v, i) => {
        const len = (v / sum) * c;
        const el = <circle key={i} className={`mc-p${i}`} cx="20" cy="20" r={r} fill="none" strokeWidth="7" strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-at} transform="rotate(-90 20 20)" />;
        at += len;
        return el;
      })}
    </svg>
  );
}

/** A table: a few rows whose bar length is the first value. */
function Rows({ series }: { series: Series[] }) {
  const vals = series[0].slice(0, 5);
  const max = Math.max(1, ...vals.map((v) => Math.abs(v ?? 0)));
  const slot = (H - 2 * PAD) / 5;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
      {vals.map((v, j) => (
        <g key={j}>
          <rect className="mc-cell" x={PAD} y={PAD + j * slot + slot * 0.3} width={34} height={slot * 0.4} />
          <rect className="mc-s0 mc-bar" x={44} y={PAD + j * slot + slot * 0.25} width={Math.max(0.6, (Math.abs(v ?? 0) / max) * (W - 44 - PAD))} height={slot * 0.5} />
        </g>
      ))}
    </svg>
  );
}

/**
 * A thumbnail of one report on the dashboard list: the shape of its chart drawn
 * as plain SVG on the server (no chart library on the list page). Colors come
 * from the theme tokens via classes (`.mc-*` in dashboards.css).
 */
export function MiniChart({ preview }: { preview: TilePreview }) {
  if (preview.kind === "empty") return null;
  const { chart, series, value, unit } = preview;
  switch (chart) {
    case "line":
    case "radar":
    case "scatter":
      return <Lines series={series} area={false} />;
    case "area":
      return <Lines series={series} area />;
    case "bar":
    case "timeline":
      return <Bars series={series} stacked={false} />;
    case "stacked":
      return <Bars series={series} stacked />;
    case "hbar":
      return <HBars series={series} />;
    case "pie":
      return <Pie series={series} />;
    case "kpi":
    case "gauge":
      return (
        <span className="mc-kpi">
          {value === null ? "–" : fmt(value)}
          {unit && value !== null && <small> {unit}</small>}
        </span>
      );
    default:
      return <Rows series={series} />;
  }
}

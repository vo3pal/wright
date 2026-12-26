import { useState } from "react";
import { ArrowRight, Info, TriangleAlert } from "lucide-react";
import { formatValue, pointLabel, visual, type Snapshot } from "./richReply";

function Report({ chart, compact }: { chart: Snapshot; compact: boolean }) {
  const { labels, series, unit, kind } = chart;
  const [hover, setHover] = useState<number>();
  const all = series.flatMap(s => s.values.filter((v): v is number => v !== null));
  const min = Math.min(0, ...all);
  const max = Math.max(0, ...all);
  const h = compact ? 48 : 130;
  const x = (i: number) => labels.length === 1 ? 250 : 6 + i * 488 / (labels.length - 1);
  const scale = (n: number) => (n - min) / (max - min || 1);
  const y = (v: number) => h - 5 - scale(v) * (h - 10);
  const at = Math.min(hover ?? labels.length - 1, labels.length - 1);
  const value = (i: number, j: number) => formatValue(series[j]!.values[i]!, unit);
  return <figure className="reply-report" data-report-ref={chart.ref} aria-label={`${chart.title} for ${chart.game}`}>
    <figcaption><strong>{chart.title}</strong> <span>({unit === "ratio" ? "%" : unit})</span></figcaption>
    <div>{chart.game} &middot; {chart.period} UTC</div>
    {kind === "line" ? <>
      <div className="report-key">{series.map((s, j) => <span key={j}>
        <svg width="22" height="10" aria-hidden="true"><path d="M0 5 H22" stroke="currentColor" strokeWidth="2" strokeDasharray={dash[j]} /></svg>
        {s.name} <b>{value(at, j)}</b>
      </span>)}</div>
      <div className="report-plot">
      {!compact && <div className="report-scale" aria-hidden="true">
        {max !== min && <><span>{formatValue(max, unit)}</span><span>{formatValue((min + max) / 2, unit)}</span></>}
        <span>{formatValue(min, unit)}</span>
      </div>}
      <svg role="slider" aria-label="Inspect day" tabIndex={0} aria-valuemin={1} aria-valuemax={labels.length} aria-valuenow={at + 1}
        aria-valuetext={`${pointLabel(chart,at)}: ${series.map((s,j) => `${s.name} ${value(at,j)}`).join(", ")}`}
        viewBox={`0 0 500 ${h}`} width="100%" height={h} preserveAspectRatio="none"
        onKeyDown={e => {
          if (!["Home", "End", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
          e.preventDefault();
          const next = at + (e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 1);
          setHover(e.key === "Home" ? 0 : e.key === "End" ? labels.length - 1 : Math.min(labels.length - 1, Math.max(0, next)));
        }}
        onPointerMove={e => {
          const rect = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.round((e.clientX - rect.left) / rect.width * (labels.length - 1))));
        }} onPointerLeave={() => setHover(undefined)}>
        {[0, 0.5, 1].map(f => <path key={f} d={`M0 ${y(min + f * (max - min))}h500`} stroke="currentColor" opacity=".18" />)}
        {series.map((s,j) => <g key={j} fill="currentColor" className={j === 0 ? "text-accent" : "text-secondary"}>
          <path fill="none" vectorEffect="non-scaling-stroke" stroke="currentColor" strokeWidth={2} strokeDasharray={dash[j]}
            d={s.values.map((v,i) => v == null ? "" : `${s.values[i - 1] == null ? "M" : "L"}${x(i)} ${y(v)}`).join(" ")} />
          {s.values.map((v,i) => v !== null && (at === i || (s.values[i-1] == null && s.values[i+1] == null)) &&
            <circle key={i} cx={x(i)} cy={y(v)} r={3.5} />)}
        </g>)}
        <path d={`M${x(at)} 0v${h}`} stroke="currentColor" opacity=".45" />
      </svg>
      <div className="report-axis"><span>{labels[0]}</span>{labels.length > 1 && <span>{labels.at(-1)}</span>}</div>
      </div>
      <div className="report-focus">{pointLabel(chart,at)} UTC</div>
    </> : <div className="report-bars">
      {labels.map((name,i) => {
        const count = series[0]!.values[i], prev = series[0]!.values[i - 1];
        const loss = kind === "funnel" && prev && count != null && count < prev ? ` (${((prev-count)/prev*100).toFixed(1)}% lost)` : "";
        return <div key={i}><div className="report-axis"><span>{name}</span><b>{value(i,0)}{loss}</b></div>
          {count != null && <div className="report-bar"><div style={{ width: `${Math.abs(scale(count) - scale(0)) * 100}%`, marginLeft: `${Math.min(scale(count),scale(0))*100}%` }} /></div>}
        </div>;
      })}
    </div>}
    {kind === "funnel" && <small>Unique users, not attempts. Roblox can infer skipped steps.</small>}
    {all.length < series.length * labels.length && <small> Gaps mean unavailable data, not zero.</small>}
    <details>
      <summary>View data</summary>
      <div className="overflow-x-auto"><table className="markdown-table">
        <thead><tr><th scope="col">{kind === "line" ? "Day (UTC)" : kind === "funnel" ? "Step" : "Category"}</th>{series.map((s,j) => <th scope="col" key={j}>{s.name}</th>)}</tr></thead>
        <tbody>{labels.map((_,i) => <tr key={i}><th scope="row">{pointLabel(chart,i)}</th>{series.map((s,j) => <td key={j}>{formatValue(s.values[i]!,unit,true)}</td>)}</tr>)}</tbody>
      </table></div>
    </details>
    <small>Roblox Analytics &middot; Retrieved {chart.asOf.slice(0,16).replace("T"," ")} UTC</small>
  </figure>;
}

const dash = [undefined, "6 4", "2 3", "9 3 2 3", "12 5", "3 5 10 5"];
export function RichBlock({ text, reports, streaming }: { text: string; reports: ReadonlyMap<string, Snapshot>; streaming: boolean }) {
  const block = visual(text, reports);
  if (!block) return streaming ? <span role="status">Preparing visual...</span> : <pre className="whitespace-pre-wrap wrap-anywhere">{text}</pre>;
  if ("chart" in block) return <Report chart={block.chart} compact={block.view === "comparison"} />;
  if (block.view === "flow") return <div className="reply-flow" aria-label="Illustrative flow">
    <strong>Illustration</strong>{block.steps.map((step, i) => <span key={i}>{i > 0 && <ArrowRight size={14} aria-hidden="true" />}{step}</span>)}
  </div>;
  return <aside className="reply-aside">{block.view === "warning" ? <TriangleAlert size={16} className="text-warn" /> : <Info size={16} />}{block.text}</aside>;
}

import type { QueueLoad } from "@/lib/report/schema";

type Props = { queues: QueueLoad[]; filter: string; channels?: string };

export function Queues({ queues, filter, channels }: Props) {
  const shown = filter ? queues.filter((q) => q.name === filter) : queues;
  const max = Math.max(1, ...queues.map((q) => q.open));
  const pct = (n: number) => `${(n / max) * 100}%`;

  return (
    <div className="card">
      <h3>Offene Tickets nach Queue</h3>
      <div className="sub">Bestand und Alter – wo der Rückstau tatsächlich liegt</div>
      <div className="queues">
        {shown.map((q) => (
          <div className="qrow" key={q.name}>
            <span className="n" title={q.name}>
              {q.name}
            </span>
            <div className="qbar" role="img" aria-label={`${q.under24h} unter 24 h, ${q.from24to48h} 24–48 h, ${q.over48h} über 48 h`}>
              <b className="a" style={{ width: pct(q.under24h) }} />
              <b className="b" style={{ width: pct(q.from24to48h) }} />
              <b className="c" style={{ width: pct(q.over48h) }} />
            </div>
            <span className="c2">
              <b>{q.open}</b> · {q.over48h} &gt; 48 h
            </span>
          </div>
        ))}
        {shown.length === 0 && <p className="empty">Keine offenen Tickets in dieser Queue.</p>}
      </div>
      <div className="qlegend">
        <span>
          <i style={{ background: "var(--nc-light)" }} />
          &lt; 24 h
        </span>
        <span>
          <i style={{ background: "var(--nc)" }} />
          24–48 h
        </span>
        <span>
          <i style={{ background: "var(--bad)" }} />
          &gt; 48 h
        </span>
      </div>
      {channels && (
        <div className="sub" style={{ margin: "16px 0 0" }}>
          Eingang nach Kanal (letzter Werktag): {channels}
        </div>
      )}
    </div>
  );
}

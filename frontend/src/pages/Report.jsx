import { useEffect, useRef, useState } from "react";
import { createReport, getConnections, getReport, reportMarkdownUrl } from "../api.js";
import { Banner, Empty, Icon, Loading, Spinner } from "../ui.jsx";
import { LOCALE, formatDateTime, formatDuration, isActive } from "../util.js";

// Loads the run's report and keeps polling while one is being generated. After a successful run the backend
// starts generating automatically, which can be a moment after the run's state flipped, so a run that ended
// only seconds ago is also polled while there is no report yet.
export function useReport(runId, meta) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((t) => t + 1);
  const state = meta?.state;
  const finishedAt = meta?.finished_at;

  useEffect(() => {
    let cancelled = false, timer;
    const load = () => getReport(runId).then((r) => {
      if (cancelled) return;
      setReport(r);
      setError(null);
      const justEnded = r.status === "none" && finishedAt && Date.now() / 1000 - finishedAt < 15;
      if (r.status === "generating" || justEnded) timer = setTimeout(load, 2000);
    }).catch((e) => { if (!cancelled) setError(e.message); });
    load();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [runId, state, finishedAt, tick]);

  return [report, refresh, error];
}

// LLMs like `inline code`; render it instead of showing the backticks
function T({ children }) {
  const parts = String(children ?? "").split(/`([^`\n]+)`/);
  return parts.map((x, i) => (i % 2 ? <code key={i}>{x}</code> : x));
}

const SEVERITIES = ["critical", "high", "medium", "low", "info"];
const SEVERITY_TONE = { critical: "bad", high: "bad", medium: "warn", low: "accent", info: "muted" };

function StepRefs({ ns, steps, onJump }) {
  if (!ns?.length) return null;
  return (
    <span className="steprefs">
      {ns.map((n) => {
        const s = steps?.[n];
        return (
          <button key={n} type="button" className="stepref" title={s ? `${s.tool}: ${s.args}` : `step ${n}`}
            onClick={() => s && onJump(s.span_id)}>#{n}</button>
        );
      })}
    </span>
  );
}

function Facts({ f }) {
  const rows = [
    ["Use case", <code>{f.use_case}</code>],
    ["Target", f.target ? <code>{f.target}</code> : "–"],
    ["Model", f.model ? <code>{f.model}</code> : "–"],
    ["Duration", formatDuration(f.duration_seconds)],
    ["Rounds", f.rounds],
    ["Actions", `${f.actions}${f.failed_actions ? ` (${f.failed_actions} failed)` : ""}`],
    ["Tokens", (f.tokens ?? 0).toLocaleString(LOCALE)],
    ["Cost", `$${(f.cost_usd ?? 0).toFixed(4)}`],
  ];
  return (
    <div className="facts card">
      <div className={`facts-outcome ${f.success ? "is-ok" : "is-bad"}`}>
        <Icon name={f.success ? "check" : "x"} size={16} />
        <div><span>Outcome</span><b>{f.outcome}</b></div>
      </div>
      <dl>
        {rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      <p className="facts-note"><Icon name="shield" size={12} /> Taken from the run log, not written by the LLM.</p>
    </div>
  );
}

function Generate({ runId, meta, label, onStarted }) {
  const [connections, setConnections] = useState(null);
  const [cid, setCid] = useState(meta.connection_id ?? "");
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getConnections().then((r) => {
      setConnections(r.connections);
      if (!r.connections.some((c) => c.id === cid)) setCid(r.connections[0]?.id ?? "");
    }).catch(() => setConnections([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function go() {
    setBusy(true); setError(null);
    try { await createReport(runId, cid); onStarted(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  if (!connections) return <Spinner />;
  if (!connections.length) return <p className="dim">Create an LLM connection to generate reports.</p>;
  return (
    <div className="generate">
      <select className="input" value={cid} onChange={(e) => setCid(e.target.value)} aria-label="LLM connection for the report">
        {connections.map((c) => <option key={c.id} value={c.id}>{c.name}{c.id === meta.connection_id ? " (used by this run)" : ""}</option>)}
      </select>
      <button className="btn btn-primary" onClick={go} disabled={busy || !cid}>
        {busy ? <><Spinner size="sm" /> Starting…</> : <><Icon name="sparkles" size={14} /> {label}</>}
      </button>
      {error && <Banner tone="error">{error}</Banner>}
    </div>
  );
}

function Generating({ report }) {
  const [now, setNow] = useState(Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now() / 1000), 1000); return () => clearInterval(t); }, []);
  return (
    <div className="generating card">
      <div className="generating-orb"><Icon name="sparkles" size={22} /></div>
      <div>
        <h3>Writing the report… <span className="mono dim">{formatDuration(now - report.started_at)}</span></h3>
        <p className="dim">The LLM is reading the run log. This usually takes 1–2 minutes, and you can leave this page.</p>
        <div className="progress"><span /></div>
      </div>
    </div>
  );
}

function Popover({ label, icon, children }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const on = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", on);
    return () => document.removeEventListener("mousedown", on);
  }, [open]);
  return (
    <div className="popover" ref={ref}>
      <button className="btn" onClick={() => setOpen((v) => !v)} aria-expanded={open}><Icon name={icon} size={14} /> {label}</button>
      {open && <div className="popover-panel">{children}</div>}
    </div>
  );
}

export default function Report({ runId, meta, report, refresh, error, onJump }) {
  if (error && !report) {
    return <Banner tone="error">Could not load the report: {error}. If you just updated the web UI, restart the backend.</Banner>;
  }
  if (!report) return <Loading label="Loading report…" />;
  if (report.status === "generating") return <Generating report={report} />;

  if (report.status === "none" || report.status === "failed") {
    return (
      <div className="report-empty">
        {report.status === "failed" && <Banner tone="error">Report generation failed: {report.error}</Banner>}
        {isActive(meta.state) ? (
          <Empty icon="file" title="No report yet">A report is written automatically when the run ends successfully.</Empty>
        ) : (
          <Empty icon="file" title={report.status === "failed" ? "Try again" : "No report for this run"}
            action={<Generate runId={runId} meta={meta} label="Generate report" onStarted={refresh} />}>
            {report.status === "failed" ? "Possibly with another connection. " :
              "Reports are written automatically after successful runs; for this run you can generate one by hand. "}
            The LLM reads the run's log and summarises it, which costs tokens on the chosen connection.
          </Empty>
        )}
      </div>
    );
  }

  const r = report.report;
  const u = report.usage ?? {};
  const steps = report.steps ?? {};
  const caveats = [...(r?.caveats ?? []), ...(report.input_caveats ?? [])];
  const sevCounts = SEVERITIES.map((s) => [s, (r?.findings ?? []).filter((x) => x.severity === s).length]).filter(([, n]) => n);

  return (
    <div className="report">
      <div className="report-main">
        <header className="report-head">
          <div className="eyebrow"><Icon name="sparkles" size={12} /> AI-generated report</div>
          {r?.headline && <h2><T>{r.headline}</T></h2>}
          <p className="report-byline">
            Written by <code>{u.model ?? "an LLM"}</code> from the run log · {formatDateTime(report.generated_at)}
            {" "}· {((u.input_tokens ?? 0) + (u.output_tokens ?? 0)).toLocaleString(LOCALE)} tokens{u.cost ? ` · $${u.cost.toFixed(4)}` : ""}
            {u.seconds != null && ` · ${formatDuration(u.seconds)}`}
          </p>
          <div className="report-actions">
            <a className="btn" href={reportMarkdownUrl(runId)} download><Icon name="download" size={14} /> Markdown</a>
            <Popover label="Regenerate" icon="refresh">
              <p className="small dim">Write a new report, optionally with a different model.</p>
              <Generate runId={runId} meta={meta} label="Regenerate" onStarted={refresh} />
            </Popover>
          </div>
        </header>

        {!r ? (
          <section>
            <Banner tone="warn">The model did not return the structured format, so its answer is shown as it was.</Banner>
            <pre className="raw">{report.raw}</pre>
          </section>
        ) : (
          <>
            <section className="r-summary">
              <p className="lead"><T>{r.summary}</T></p>
              {r.outcome && <p className="r-outcome"><b>Outcome</b> <T>{r.outcome}</T></p>}
            </section>

            {r.attack_path.length > 0 && (
              <section>
                <h3 className="r-h"><Icon name="target" size={15} /> Attack path</h3>
                <ol className="path">
                  {r.attack_path.map((x, i) => (
                    <li key={i}>
                      <div className="path-title"><T>{x.title}</T> <StepRefs ns={x.steps} steps={steps} onJump={onJump} /></div>
                      <p><T>{x.description}</T></p>
                    </li>
                  ))}
                </ol>
              </section>
            )}

            {r.findings.length > 0 && (
              <section>
                <h3 className="r-h">
                  <Icon name="alert" size={15} /> Findings
                  <span className="sev-strip">
                    {sevCounts.map(([s, n]) => <span key={s} className={`tag tag-${SEVERITY_TONE[s]}`}>{n} {s}</span>)}
                  </span>
                </h3>
                {r.findings.map((x, i) => (
                  <article key={i} className={`finding tone-${SEVERITY_TONE[x.severity]}`}>
                    <div className="finding-head">
                      <span className={`tag tag-${SEVERITY_TONE[x.severity]} tag-cap`}>{x.severity}</span>
                      <b><T>{x.title}</T></b>
                      <StepRefs ns={x.evidence_steps} steps={steps} onJump={onJump} />
                    </div>
                    <p><T>{x.description}</T></p>
                    {x.remediation && <div className="remediation"><Icon name="shield" size={13} /> <div><b>Fix</b> <T>{x.remediation}</T></div></div>}
                  </article>
                ))}
              </section>
            )}

            {r.dead_ends.length > 0 && (
              <section>
                <h3 className="r-h"><Icon name="x" size={15} /> Dead ends <span className="r-h-sub">tried and did not work</span></h3>
                <ul className="bullets">
                  {r.dead_ends.map((x, i) => <li key={i}><T>{x.description}</T> <StepRefs ns={x.steps} steps={steps} onJump={onJump} /></li>)}
                </ul>
              </section>
            )}

            {r.recommendations.length > 0 && (
              <section>
                <h3 className="r-h"><Icon name="check" size={15} /> Recommendations</h3>
                <ul className="bullets bullets-check">{r.recommendations.map((x, i) => <li key={i}><T>{x}</T></li>)}</ul>
              </section>
            )}

            {r.glossary.length > 0 && (
              <section>
                <details className="glossary">
                  <summary><Icon name="book" size={14} /> Terms explained <span className="dim">({r.glossary.length})</span></summary>
                  <dl>{r.glossary.map((x, i) => <div key={i}><dt>{x.term}</dt><dd><T>{x.explanation}</T></dd></div>)}</dl>
                </details>
              </section>
            )}
          </>
        )}

        {caveats.length > 0 && (
          <section className="caveats">
            <h3 className="r-h"><Icon name="info" size={15} /> Caveats</h3>
            <ul className="bullets">{caveats.map((x, i) => <li key={i}><T>{x}</T></li>)}</ul>
          </section>
        )}
        <p className="report-foot">This report was written by an LLM. Click a step number <span className="stepref stepref-demo">#</span> to check it against the log.</p>
      </div>

      <aside className="report-aside">
        <Facts f={report.facts} />
      </aside>
    </div>
  );
}

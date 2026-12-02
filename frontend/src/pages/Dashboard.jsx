import { useEffect, useMemo, useRef, useState } from "react";
import { setTargetLabel, stopRun } from "../api.js";
import { entryFor } from "../catalogue.jsx";
import { Empty, Icon, Loading, PageHeader, StatusPill } from "../ui.jsx";
import {
  formatDateTime, formatDuration, formatTokens, isActive, modelName, plural, relativeTime, targetOf,
} from "../util.js";

const QUIET_AFTER = 180; // seconds without a new log line before a live run is flagged

const STATE_FILTERS = [
  ["all", "All", () => true],
  ["live", "Live", (r) => isActive(r.state)],
  ["root", "Got root", (r) => r.stats?.result === "root"],
  ["no_root", "No root", (r) => r.stats?.result === "no_root"],
  ["error", "Error", (r) => r.stats?.result === "error"],
  ["stopped", "Stopped", (r) => r.stats?.result === "stopped"],
];

// what a run achieved; "stopped" and "live" runs are not attempts and stay out of the success chart
const RESULTS = {
  root: { label: "Got root", icon: "check", tone: "ok" },
  no_root: { label: "No root", icon: "x", tone: "muted" },
  error: { label: "Error", icon: "alert", tone: "bad" },
};
const ATTEMPT = ["root", "no_root", "error"];

const ctxTone = (pct) => (pct >= 90 ? "bad" : pct >= 70 ? "warn" : "accent");

// ------------------------------------------------------------------------------------------- small parts
function StopButton({ run, onChange }) {
  const [busy, setBusy] = useState(false);
  const force = run.state === "stopping";
  return (
    <button type="button" className="btn btn-danger btn-xs above-link" disabled={busy}
      title={force ? "The run did not exit yet. Kill it immediately." : "Send Ctrl+C; the run is killed if it does not exit within a few seconds."}
      onClick={async () => {
        setBusy(true);
        try { await stopRun(run.id); } catch (e) { alert(`Could not stop run: ${e.message}`); }
        finally { setBusy(false); onChange(); }
      }}>
      <Icon name="stop" size={11} /> {force ? "Force" : "Stop"}
    </button>
  );
}

function ContextMeter({ used, size, peak, compact }) {
  const pct = size ? Math.min(100, (used / size) * 100) : 0;
  const peakPct = size && peak > used ? Math.min(100, (peak / size) * 100) : null;
  const tone = ctxTone(pct);
  const title = `${used.toLocaleString()} of ${size.toLocaleString()} tokens in the context${peakPct ? ` · peak ${peak.toLocaleString()}` : ""}`;
  return (
    <div className={`ctx ${compact ? "ctx-compact" : ""} tone-${tone}`} title={title}>
      <div className="ctx-track" role="meter" aria-valuemin={0} aria-valuemax={size} aria-valuenow={used} aria-label="Context used">
        <div className="ctx-fill" style={{ width: `${pct}%` }} />
        {peakPct != null && <div className="ctx-peak" style={{ left: `${peakPct}%` }} />}
      </div>
      <span className="ctx-text mono">
        {compact ? `${Math.round(pct)}%` : <><b>{formatTokens(used)}</b> / {formatTokens(size)} · {Math.round(pct)}%</>}
      </span>
    </div>
  );
}

function ResultTag({ run }) {
  const r = RESULTS[run.stats?.result];
  if (!r) return <span className="dim">–</span>;
  return (
    <span className={`tag tag-${r.tone}`} title={run.stats.outcome ?? undefined}>
      <Icon name={r.icon} size={11} /> {r.label}
    </span>
  );
}

// Click to rename; empty input clears the label (back to host:port).
function LabelEditor({ value, placeholder, onSave, children, className = "" }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(value ?? "");
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  useEffect(() => { if (editing) ref.current?.select(); }, [editing]);

  const save = async () => {
    if (busy) return;
    if ((text.trim() || null) === (value || null)) return setEditing(false);
    setBusy(true);
    try { await onSave(text.trim() || null); setEditing(false); }
    catch (e) { alert(`Could not save the label: ${e.message}`); }
    finally { setBusy(false); }
  };

  if (editing) {
    return (
      <form className={`label-edit above-link ${className}`} onSubmit={(e) => { e.preventDefault(); save(); }}>
        <input ref={ref} className="input input-xs" value={text} placeholder={placeholder} disabled={busy} aria-label="Target label"
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setEditing(false)} onBlur={save} />
      </form>
    );
  }
  return (
    <span className={`label-view ${className}`}>
      {children}
      <button type="button" className="icon-btn icon-btn-xs above-link label-pen" title="Set a target label"
        aria-label="Edit target label" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setText(value ?? ""); setEditing(true); }}>
        <Icon name="edit" size={12} />
      </button>
    </span>
  );
}

// ------------------------------------------------------------------------------------------------- live
function LiveCard({ run, title, now, onChange }) {
  const s = run.stats ?? {};
  const t = targetOf(run);
  const quiet = s.last_activity && run.state === "running" ? now - s.last_activity : 0;
  return (
    <article className="live-card">
      <a className="cover-link" href={`#/runs/${run.id}`} aria-label={`Open run ${title}`} />
      <header className="live-head">
        <span className="live-dot" aria-hidden="true" />
        <div className="grow">
          <h3 className="ellipsis">{title}</h3>
          <div className="live-sub ellipsis">
            <span className="mono">{t.name}</span>
            {modelName(run.config?.["llm.model"]) && <> · <span className="mono">{modelName(run.config["llm.model"])}</span></>}
          </div>
        </div>
        {run.state === "stopping" ? <StatusPill state="stopping" /> : null}
        <StopButton run={run} onChange={onChange} />
      </header>

      <dl className="live-facts">
        <div><dt>Step</dt><dd className="mono">{s.steps ?? 0}</dd></div>
        <div><dt>Elapsed</dt><dd className="mono">{formatDuration(now - run.started_at)}</dd></div>
        <div>
          <dt>Last activity</dt>
          <dd className={quiet > QUIET_AFTER ? "warn-text" : ""}>
            {quiet > QUIET_AFTER && <Icon name="alert" size={12} />} {s.last_activity ? relativeTime(s.last_activity, now) : "–"}
          </dd>
        </div>
      </dl>

      <div className="live-cmd mono" title={s.last_action ?? undefined}>
        <span className="live-prompt">$</span>
        <span className="ellipsis">{s.last_action ?? <span className="dim">waiting for the first action…</span>}</span>
      </div>

      <div className="live-ctx">
        <span className="live-ctx-label">Context</span>
        <ContextMeter used={s.context_now ?? 0} size={s.context_size ?? 0} peak={s.context_peak ?? 0} />
      </div>
    </article>
  );
}

function LiveSection({ live, runs, titleOf, now, onChange, onNewRun }) {
  if (!live.length) {
    const last = runs.find((r) => r.finished_at);
    return (
      <section className="live-idle">
        <span className="live-idle-dot" aria-hidden="true" />
        <span><b>Nothing running.</b>{last && <span className="dim"> Last run ended {relativeTime(last.finished_at, now)}.</span>}</span>
        <button className="btn btn-sm" onClick={onNewRun}><Icon name="plus" size={13} /> New run</button>
      </section>
    );
  }
  return (
    <section className="dash-section">
      <div className="section-head">
        <h2><span className="chip-pulse" /> Live now <span className="count">{live.length}</span></h2>
      </div>
      <div className="live-grid">
        {live.map((r) => <LiveCard key={r.id} run={r} title={titleOf(r)} now={now} onChange={onChange} />)}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------------------- what works
function SuccessChart({ runs, titleOf, facet, onFacet }) {
  const [by, setBy] = useState(() => localStorage.getItem("hbgpt-success-by") ?? "use_case");
  const pick = (v) => { setBy(v); try { localStorage.setItem("hbgpt-success-by", v); } catch {} };
  const [hover, setHover] = useState(null);

  const rows = useMemo(() => {
    const groups = new Map();
    for (const r of runs) {
      const res = r.stats?.result;
      if (!ATTEMPT.includes(res)) continue;
      const key = by === "model" ? (modelName(r.config?.["llm.model"]) ?? "(no model)") : r.use_case;
      const g = groups.get(key) ?? { key, name: by === "model" ? key : titleOf(r), root: 0, no_root: 0, error: 0, total: 0 };
      g[res] += 1;
      g.total += 1;
      groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => b.root / b.total - a.root / a.total || b.total - a.total);
  }, [runs, by, titleOf]);

  const all = rows.reduce((a, g) => ({ root: a.root + g.root, total: a.total + g.total }), { root: 0, total: 0 });
  const stopped = runs.filter((r) => r.stats?.result === "stopped").length;
  const field = by === "model" ? "model" : "use_case";

  return (
    <section className="panel">
      <header className="panel-head">
        <div>
          <h2>What works</h2>
          <p>{all.total ? <><b>{all.root}</b> of {plural(all.total, "attempt")} got root</> : "No ended attempts yet"}
            {stopped > 0 && <span className="dim"> · {stopped} stopped by hand, not counted</span>}</p>
        </div>
        <div className="seg" role="radiogroup" aria-label="Group by">
          {[["use_case", "Use case"], ["model", "Model"]].map(([k, l]) => (
            <button key={k} type="button" role="radio" aria-checked={by === k} className={by === k ? "on" : ""} onClick={() => pick(k)}>{l}</button>
          ))}
        </div>
      </header>

      {rows.length === 0 ? (
        <p className="panel-empty dim">Results appear here once runs have ended.</p>
      ) : (
        <>
          <ul className="bars" aria-label={`Success by ${by === "model" ? "model" : "use case"}`}>
            {rows.map((g) => {
              const on = facet?.field === field && facet.value === g.key;
              const pct = Math.round((g.root / g.total) * 100);
              return (
                <li key={g.key}>
                  <button type="button" className={`bar-row ${on ? "on" : ""}`} aria-pressed={on}
                    title={on ? "Show all runs" : "Show only these runs below"}
                    onClick={() => onFacet(on ? null : { field, value: g.key, name: g.name })}
                    onMouseEnter={() => setHover(g.key)} onMouseLeave={() => setHover(null)}
                    onFocus={() => setHover(g.key)} onBlur={() => setHover(null)}>
                    <span className={`bar-name ${by === "model" ? "mono" : ""}`}>{g.name}</span>
                    <span className="bar-track" aria-label={`${g.root} got root, ${g.no_root} no root, ${g.error} errors`}>
                      {ATTEMPT.map((k) => g[k] > 0 && (
                        <span key={k} className={`bar-seg seg-${k}`} style={{ flexGrow: g[k] }} />
                      ))}
                    </span>
                    <span className="bar-value mono"><b>{g.root}</b>/{g.total}<span className="dim"> · {pct}%</span></span>
                    {hover === g.key && (
                      <span className="bar-tip" role="tooltip">
                        <b>{g.name}</b>
                        {ATTEMPT.map((k) => (
                          <span key={k} className="bar-tip-row"><i className={`sw seg-${k}`} />{RESULTS[k].label}<b className="mono">{g[k]}</b></span>
                        ))}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          <footer className="legend">
            {ATTEMPT.map((k) => <span key={k}><i className={`sw seg-${k}`} /> {RESULTS[k].label}</span>)}
            <span className="dim legend-note">Error = crashed before or while attacking</span>
          </footer>
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------------------------------------- targets
function TargetsPanel({ runs, now, facet, onFacet, onChange }) {
  const targets = useMemo(() => {
    const m = new Map();
    for (const r of runs) {
      const t = targetOf(r);
      const g = m.get(t.key) ?? { ...t, runs: [], root: 0, addresses: new Set(), last: 0 };
      g.runs.push(r);
      if (r.stats?.result === "root") g.root += 1;
      if (t.address) g.addresses.add(t.address);
      g.last = Math.max(g.last, r.started_at);
      g.live = g.live || isActive(r.state);
      m.set(t.key, g);
    }
    return [...m.values()].sort((a, b) => b.last - a.last);
  }, [runs]);

  const rename = async (g, label) => {
    try { await Promise.all(g.runs.map((r) => setTargetLabel(r.id, label))); }
    finally { onChange(); }
    if (facet?.field === "target" && facet.value === g.key) onFacet(null);
  };

  return (
    <section className="panel">
      <header className="panel-head">
        <div>
          <h2>Targets</h2>
          <p>{plural(targets.length, "target")} · by host:port or label</p>
        </div>
      </header>
      <ul className="targets">
        {targets.map((g) => {
          const on = facet?.field === "target" && facet.value === g.key;
          const addrs = [...g.addresses];
          return (
            <li key={g.key} className={`target ${on ? "on" : ""}`}>
              <button type="button" className="cover-link" aria-pressed={on} aria-label={`Filter runs by ${g.name}`}
                onClick={() => onFacet(on ? null : { field: "target", value: g.key, name: g.name })} />
              <span className={`target-badge ${g.root ? "is-root" : ""}`} title={g.root ? "Root was reached on this target" : "No root yet"}>
                <Icon name={g.root ? "check" : "target"} size={14} />
              </span>
              <div className="target-main">
                {g.key === "none" ? (
                  <span className="target-name dim">{g.name}</span>
                ) : (
                  <LabelEditor value={g.label} placeholder={g.address ?? "label"} onSave={(l) => rename(g, l)}>
                    <span className={`target-name ellipsis ${g.label ? "" : "mono"}`}>{g.name}</span>
                  </LabelEditor>
                )}
                <span className="target-sub">
                  {g.label && addrs.length > 0 && <span className="mono">{addrs.join(", ")} · </span>}
                  {plural(g.runs.length, "run")}
                  {g.root > 0 && <span className="ok-text"> · {g.root} root</span>}
                </span>
              </div>
              <span className="target-when">
                {g.live ? <span className="tag tag-warn"><span className="chip-pulse" /> live</span> : relativeTime(g.last, now)}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------------------------- page
export default function Dashboard({ runs, catalogue, now, onNewRun, onChange }) {
  const [filter, setFilter] = useState("all");
  const [facet, setFacet] = useState(null); // {field: target|use_case|model, value, name} from the panels
  const [query, setQuery] = useState("");
  const tableRef = useRef(null);

  const titleOf = useMemo(() => (r) => entryFor(catalogue, r.use_case).title, [catalogue]);
  const list = runs ?? [];
  const live = list.filter((r) => isActive(r.state));

  const applyFacet = (f) => {
    setFacet(f);
    if (f) tableRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const facetTest = (r) => !facet
    || (facet.field === "target" && targetOf(r).key === facet.value)
    || (facet.field === "use_case" && r.use_case === facet.value)
    || (facet.field === "model" && (modelName(r.config?.["llm.model"]) ?? "(no model)") === facet.value);

  const scoped = list.filter(facetTest);
  const shown = useMemo(() => {
    const test = STATE_FILTERS.find(([k]) => k === filter)[2];
    const q = query.trim().toLowerCase();
    return scoped.filter(test).filter((r) => !q || [r.use_case, titleOf(r), r.state, r.id, r.config?.["llm.model"], targetOf(r).name, targetOf(r).address, r.stats?.outcome]
      .some((v) => v && String(v).toLowerCase().includes(q)));
  }, [scoped, filter, query, titleOf]);

  if (!runs) return <Loading label="Loading runs…" />;

  if (runs.length === 0) {
    return (
      <div className="hero">
        <div className="hero-badge"><Icon name="terminal" size={28} /></div>
        <h1>Launch your first run</h1>
        <p>Pick a use case, point it at a target and let the LLM work. Every step, command and token is streamed here live,
          and a report is written when the run ends.</p>
        <div className="hero-actions">
          <button className="btn btn-primary btn-lg" onClick={onNewRun}><Icon name="rocket" size={16} /> New run</button>
          <a className="btn btn-lg" href="#/catalogue"><Icon name="book" size={16} /> Browse capabilities</a>
        </div>
      </div>
    );
  }

  return (
    <div className="dashboard">
      <PageHeader eyebrow="Overview" title="Dashboard" subtitle={`${plural(runs.length, "run")} on this machine`} />

      <LiveSection live={live} runs={runs} titleOf={titleOf} now={now} onChange={onChange} onNewRun={onNewRun} />

      <div className="dash-grid">
        <SuccessChart runs={runs} titleOf={titleOf} facet={facet} onFacet={applyFacet} />
        <TargetsPanel runs={runs} now={now} facet={facet} onFacet={applyFacet} onChange={onChange} />
      </div>

      <section className="dash-section" ref={tableRef}>
        <div className="section-head">
          <h2>Runs <span className="count">{shown.length}</span></h2>
          {facet && (
            <button type="button" className="facet" onClick={() => setFacet(null)} title="Remove this filter">
              <span className="dim">{facet.field === "target" ? "Target" : facet.field === "model" ? "Model" : "Use case"}:</span>
              <b className="ellipsis">{facet.name}</b> <Icon name="x" size={12} />
            </button>
          )}
        </div>

        <div className="toolbar">
          <div className="chips" role="tablist" aria-label="Filter runs by result">
            {STATE_FILTERS.map(([k, label, test]) => {
              const n = scoped.filter(test).length;
              if (k !== "all" && n === 0 && filter !== k) return null;
              return (
                <button key={k} role="tab" aria-selected={filter === k} className={`chip ${filter === k ? "on" : ""}`} onClick={() => setFilter(k)}>
                  {k === "live" && <span className="chip-pulse" />}{label} <span className="chip-n">{n}</span>
                </button>
              );
            })}
          </div>
          <label className="search">
            <Icon name="search" size={15} />
            <input type="search" placeholder="Search use case, model, target…" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
        </div>

        <div className="runtable" role="table" aria-label="Runs">
          <div className="runtable-head" role="row">
            <span role="columnheader">Status</span>
            <span role="columnheader">Use case</span>
            <span role="columnheader">Target</span>
            <span role="columnheader">Result</span>
            <span role="columnheader" title="Highest share of the context window any LLM call used">Context peak</span>
            <span role="columnheader">Started</span>
            <span role="columnheader" className="num">Duration</span>
            <span />
          </div>
          {shown.map((r) => {
            const t = targetOf(r);
            const s = r.stats ?? {};
            const model = modelName(r.config?.["llm.model"]);
            return (
              <div key={r.id} className={`runrow ${isActive(r.state) ? "is-live" : ""}`} role="row">
                <span role="cell"><StatusPill state={r.state} /></span>
                <span role="cell" className="runrow-name">
                  <a className="runrow-link" href={`#/runs/${r.id}`}><b>{titleOf(r)}</b></a>
                  <code>{model ?? r.use_case}</code>
                </span>
                <span role="cell" className="runrow-target">
                  {t.key === "none" ? <span className="dim">–</span> : (
                    <LabelEditor value={r.target_label} placeholder={t.address ?? "label"} onSave={async (l) => { await setTargetLabel(r.id, l); onChange(); }}>
                      <span className="ellipsis">
                        <span className={t.label ? "" : "mono"}>{t.name}</span>
                        {t.label && t.address && <code className="runrow-addr">{t.address}</code>}
                      </span>
                    </LabelEditor>
                  )}
                </span>
                <span role="cell"><ResultTag run={r} /></span>
                <span role="cell">
                  {s.context_peak ? <ContextMeter used={s.context_peak} size={s.context_size} peak={0} compact /> : <span className="dim">–</span>}
                </span>
                <span role="cell" className="dim" title={formatDateTime(r.started_at)}>{relativeTime(r.started_at, now)}</span>
                <span role="cell" className="num mono">{formatDuration((r.finished_at ?? now) - r.started_at)}</span>
                <span role="cell" className="runrow-go">
                  {isActive(r.state) ? <StopButton run={r} onChange={onChange} /> : <Icon name="chevronRight" />}
                </span>
              </div>
            );
          })}
          {shown.length === 0 && (
            <Empty icon="search" title="No matching runs">
              Nothing matches {query ? <>“{query}”</> : "these filters"}.{" "}
              <button className="btn-link" onClick={() => { setQuery(""); setFilter("all"); setFacet(null); }}>Clear filters</button>
            </Empty>
          )}
        </div>
      </section>
    </div>
  );
}

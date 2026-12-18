import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { eventsUrl, stopRun } from "../api.js";
import { entryFor } from "../catalogue.jsx";
import { uploadLabel } from "../Field.jsx";
import { Banner, CopyButton, Empty, Icon, Loading, PageHeader, Spinner, StatusPill } from "../ui.jsx";
import { LOCALE, cleanConsole, formatDateTime, formatDuration, isActive, plural } from "../util.js";
import Report, { useReport } from "./Report.jsx";
import { Markdown } from "../markdown.jsx";

// ---- helpers for the OpenTelemetry/GenAI spans written by hackingBuddyGPT ----
const A = {
  op: "gen_ai.operation.name",
  model: "gen_ai.request.model",
  inTok: "gen_ai.usage.input_tokens",
  outTok: "gen_ai.usage.output_tokens",
  inMsg: "gen_ai.input.messages",
  outMsg: "gen_ai.output.messages",
  tool: "gen_ai.tool.name",
  toolArgs: "gen_ai.tool.call.arguments",
  toolResult: "hackingbuddygpt.tool.result",
  role: "hackingbuddygpt.message.role",
  reasoning: "hackingbuddygpt.reasoning",
  cost: "hackingbuddygpt.cost.usd",
  section: "hackingbuddygpt.section.name",
  runState: "hackingbuddygpt.run.state",
};

const LONG_OUTPUT = 1500; // characters; longer tool results start collapsed

const text = (messages) =>
  (messages ?? []).flatMap((m) => (m.parts ?? []).map((p) => p.content ?? JSON.stringify(p))).join("\n");

const spanSeconds = (s) =>
  s.start_time && s.end_time ? (new Date(s.end_time) - new Date(s.start_time)) / 1000 : null;

function Disclosure({ title, children, open = false }) {
  return (
    <details className="disclosure" open={open}>
      <summary><Icon name="chevronRight" size={12} className="disclosure-chevron" /> {title}</summary>
      <div className="disclosure-body">{children}</div>
    </details>
  );
}

function Pre({ value, className = "" }) {
  return <pre className={className}>{value || <span className="dim">(empty)</span>}</pre>;
}

// model-written text: rendered as Markdown, or verbatim when the user switched rendering off
function Prose({ value, md, className = "" }) {
  if (!md || !value) return <Pre className={className} value={value} />;
  return <Markdown className={className} source={value} />;
}

function Timing({ span }) {
  const secs = spanSeconds(span);
  return <span className="step-meta">{secs != null && <>{secs.toFixed(1)}s · </>}{span.start_time?.slice(11, 19)}</span>;
}

function Entry({ span, expanded, md }) {
  const a = span.attributes ?? {};

  if (a[A.op] === "chat") {
    const answer = text(a[A.outMsg]);
    return (
      <div className="step step-llm">
        <div className="step-icon"><Icon name="sparkles" size={14} /></div>
        <div className="step-main">
          <header className="step-head">
            <span className="step-kind">LLM</span>
            <code className="step-model">{a[A.model]}</code>
            <span className="step-meta">
              {(a[A.inTok] ?? 0).toLocaleString(LOCALE)} → {(a[A.outTok] ?? 0).toLocaleString(LOCALE)} tok
              {a[A.cost] ? ` · $${a[A.cost].toFixed(4)}` : ""}
            </span>
            <Timing span={span} />
            <CopyButton value={answer} label="" className="icon-btn icon-btn-sm step-copy" />
          </header>
          <Prose md={md} className="llm-answer" value={answer} />
          <div className="step-extras">
            {a[A.reasoning] && <Disclosure title="Reasoning" open={expanded}><Prose md={md} className="soft" value={a[A.reasoning]} /></Disclosure>}
            <Disclosure title="Prompt" open={expanded}>
              <div className="copy-wrap"><CopyButton value={text(a[A.inMsg])} /></div>
              <Pre className="soft" value={text(a[A.inMsg])} />
            </Disclosure>
          </div>
        </div>
      </div>
    );
  }

  if (a[A.op] === "execute_tool") {
    const result = a[A.toolResult] ?? "";
    const lines = result.split("\n").length;
    const long = result.length > LONG_OUTPUT;
    const failed = span.status?.code === "ERROR";
    return (
      <div id={`span-${span.span_id}`} className={`step step-tool ${failed ? "is-error" : ""}`}>
        <div className="step-icon"><Icon name="terminal" size={14} /></div>
        <div className="step-main">
          <div className="term">
            <div className="term-bar">
              <span className="term-dots"><i /><i /><i /></span>
              <span className="term-title">{a[A.tool]}</span>
              {failed && <span className="term-err">error</span>}
              <Timing span={span} />
              <CopyButton value={a[A.toolArgs]} label="cmd" className="term-btn" />
              <CopyButton value={result} label="out" className="term-btn" />
            </div>
            <pre className="term-cmd"><span className="term-prompt">$</span>{a[A.toolArgs]}</pre>
            {long ? (
              <details className="term-more" open={expanded}>
                <summary>{lines.toLocaleString(LOCALE)} lines of output</summary>
                <pre className="term-out">{result}</pre>
              </details>
            ) : result ? (
              <pre className="term-out">{result}</pre>
            ) : (
              <pre className="term-out term-empty">(no output)</pre>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (a[A.role]) {
    return (
      <div className={`step step-msg step-msg-${a[A.role]}`}>
        <div className="step-icon"><Icon name={a[A.role] === "status" || a[A.role] === "limit" ? "info" : "message"} size={14} /></div>
        <div className="step-main">
          <header className="step-head"><span className="step-kind">{a[A.role]}</span><Timing span={span} /></header>
          <Prose md={md} className="msg-text" value={text(a[A.outMsg])} />
        </div>
      </div>
    );
  }
  return null;
}

// Spans form a tree: run → round N → sub-sections ("Asking LLM…") → chat → execute_tool.
// Sections are only written when they close, so entries of the current round may reference
// parents that are not known yet; those are shown as the round "in progress".
const byStart = (x, y) => (x.start_time ?? "").localeCompare(y.start_time ?? "");

function buildTimeline(spans) {
  const byId = new Map(spans.map((s) => [s.span_id, s]));
  const runSpan = spans.find((s) => s.parent_span_id === null && s.attributes?.[A.runState] !== undefined)
    ?? spans.find((s) => s.parent_span_id === null);
  const runId = runSpan?.span_id;
  const isSection = (s) => s.attributes?.[A.section] !== undefined;
  const rounds = spans.filter((s) => isSection(s) && s.parent_span_id === runId).sort(byStart);
  const roundIds = new Set(rounds.map((r) => r.span_id));

  const bucketOf = (s) => {
    let p = s.parent_span_id;
    for (let depth = 0; depth < 50; depth++) {
      if (p === null || p === undefined) return "run";
      if (p === runId) return "run";
      if (roundIds.has(p)) return p;
      const parent = byId.get(p);
      if (!parent) return "pending";
      p = parent.parent_span_id;
    }
    return "pending";
  };

  const buckets = new Map();
  const system = []; // run-level system prompt: shown with the configuration, not in the timeline
  const failedSub = new Map(); // round id -> names of failed sub-sections
  for (const s of spans) {
    if (s === runSpan || s.parent_span_id === null || roundIds.has(s.span_id)) continue;
    const b = bucketOf(s);
    if (b === "run" && s.attributes?.[A.role] === "system") { system.push(s); continue; }
    if (isSection(s)) {
      if (s.status?.code === "ERROR") (failedSub.get(b) ?? failedSub.set(b, []).get(b)).push(s.attributes[A.section]);
      continue;
    }
    (buckets.get(b) ?? buckets.set(b, []).get(b)).push(s);
  }
  for (const list of buckets.values()) list.sort(byStart);

  const rows = [];
  if (buckets.get("run")?.length && !rounds.length) rows.push({ kind: "entries", key: "run", entries: buckets.get("run") });
  for (const [i, r] of rounds.entries()) {
    rows.push({
      kind: "section", key: r.span_id, no: i + 1, name: r.attributes[A.section],
      failed: r.status?.code === "ERROR", failedSteps: failedSub.get(r.span_id) ?? [],
      seconds: spanSeconds(r), entries: buckets.get(r.span_id) ?? [],
    });
  }
  if (buckets.get("pending")?.length) {
    rows.push({ kind: "section", key: "pending", no: rounds.length + 1, name: `round ${rounds.length + 1}`, pending: true, failedSteps: [], entries: buckets.get("pending") });
  }
  if (buckets.get("run")?.length && rounds.length) rows.push({ kind: "entries", key: "run", entries: buckets.get("run") });
  return { runSpan, rows, systemPrompt: system.sort(byStart).map((s) => text(s.attributes[A.outMsg])).join("\n\n") };
}

function Kpi({ icon, value, label, title }) {
  return (
    <div className="kpi" title={title}>
      <Icon name={icon} size={15} />
      <div><b>{value}</b><span>{label}</span></div>
    </div>
  );
}

const TABS = [["steps", "Timeline", "list"], ["report", "Report", "file"], ["console", "Console", "terminal"], ["config", "Configuration", "sliders"]];

export default function RunView({ runId, initialTab, catalogue, onChange, onDuplicate }) {
  const [meta, setMeta] = useState(null);
  const [spans, setSpans] = useState([]);
  const [output, setOutput] = useState("");
  const [tab, setTab] = useState(TABS.some(([k]) => k === initialTab) ? initialTab : "steps");
  const [expand, setExpand] = useState({ open: false, v: 0 }); // bumping v re-mounts <details> with the new default
  const [follow, setFollow] = useState(true);
  const [markdown, setMarkdown] = useState(() => localStorage.getItem("runview.markdown") !== "0");
  useEffect(() => { localStorage.setItem("runview.markdown", markdown ? "1" : "0"); }, [markdown]);
  const [now, setNow] = useState(Date.now() / 1000);
  const [stopError, setStopError] = useState(null);
  const outRef = useRef(null);
  const paneRef = useRef(null);

  // scrolling up in the timeline pauses following; scrolling back to the bottom resumes it
  function onPaneScroll(e) {
    const p = e.currentTarget;
    const atBottom = p.scrollHeight - p.scrollTop - p.clientHeight < 40;
    if (atBottom !== follow) setFollow(atBottom);
  }

  useEffect(() => {
    const es = new EventSource(eventsUrl(runId));
    es.addEventListener("state", (e) => { setMeta(JSON.parse(e.data)); onChange?.(); });
    es.addEventListener("span", (e) => setSpans((old) => {
      const s = JSON.parse(e.data);
      // the run span is written twice (start and end) with the same id; keep the latest
      const i = old.findIndex((o) => o.span_id === s.span_id);
      if (i < 0) return [...old, s];
      const copy = old.slice(); copy[i] = s; return copy;
    }));
    es.addEventListener("output", (e) => setOutput((o) => o + JSON.parse(e.data)));
    es.onerror = () => es.close(); // the server closes the stream when the run is over
    return () => es.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  const running = meta && isActive(meta.state);
  const [report, refreshReport, reportError] = useReport(runId, meta);

  // keep the tab in the URL so it survives reloads and can be shared
  useEffect(() => {
    const want = `#/runs/${runId}${tab === "steps" ? "" : `/${tab}`}`;
    if (window.location.hash !== want) history.replaceState(null, "", want);
  }, [runId, tab]);

  // from a step number in the report to that step in the timeline
  function jumpToSpan(spanId) {
    setFollow(false);
    setTab("steps");
    setTimeout(() => {
      const el = document.getElementById(`span-${spanId}`);
      if (!el) return;
      const round = el.closest("details");
      if (round) round.open = true;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
    }, 30);
  }

  function jumpToRound(key) {
    setFollow(false);
    const el = document.getElementById(`round-${key}`);
    if (!el) return;
    el.open = true;
    el.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [running]);

  // follow live output
  useEffect(() => {
    if (!follow || !running) return;
    if (tab === "console" && outRef.current) outRef.current.scrollTop = outRef.current.scrollHeight;
    if (tab === "steps" && paneRef.current) {
      paneRef.current.scrollTop = paneRef.current.scrollHeight;
    }
  }, [spans, output, tab, follow, running]);

  const { runSpan, rows, systemPrompt } = useMemo(() => buildTimeline(spans), [spans]);

  // size the timeline pane so that it ends at the bottom of the viewport when the page is not scrolled
  const hasPane = tab === "steps" && rows.length > 0;
  useLayoutEffect(() => {
    if (!hasPane) return;
    const fit = () => {
      const el = paneRef.current?.parentElement; // .timeline-layout: holds the timeline and the rounds sidebar
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      el.style.height = `${Math.max(320, window.innerHeight - top - 24)}px`;
    };
    fit();
    const t = setTimeout(fit, 400); // after the page's enter animation
    window.addEventListener("resize", fit);
    const ro = new ResizeObserver(fit);
    const head = paneRef.current?.closest(".runview");
    if (head) [...head.children].slice(0, -1).forEach((c) => ro.observe(c)); // header, KPIs, tab bar
    return () => { clearTimeout(t); window.removeEventListener("resize", fit); ro.disconnect(); };
  }, [hasPane, meta?.state]);
  const consoleText = useMemo(() => cleanConsole(output), [output]);
  const totals = useMemo(() => spans.reduce(
    (t, s) => ({
      inTok: t.inTok + (s.attributes?.[A.inTok] ?? 0),
      outTok: t.outTok + (s.attributes?.[A.outTok] ?? 0),
      cost: t.cost + (s.attributes?.[A.cost] ?? 0),
      llm: t.llm + (s.attributes?.[A.op] === "chat" ? 1 : 0),
      tools: t.tools + (s.attributes?.[A.op] === "execute_tool" ? 1 : 0),
    }),
    { inTok: 0, outTok: 0, cost: 0, llm: 0, tools: 0 }
  ), [spans]);

  if (!meta) return <Loading label="Connecting to run…" />;

  const result = runSpan?.attributes?.[A.runState];
  const sections = rows.filter((r) => r.kind === "section");
  const rounds = sections.filter((r) => !r.pending).length;
  const duration = (meta.finished_at ?? now) - meta.started_at;
  const cfg = meta.config ?? {};
  const entry = entryFor(catalogue, meta.use_case);

  async function stop() {
    setStopError(null);
    try { setMeta(await stopRun(runId)); } catch (e) { setStopError(e.message); }
  }

  const stopButton = (small) => running && (
    <button className={`btn btn-danger ${small ? "btn-sm" : ""}`} onClick={stop}
      title={meta.state === "stopping" ? "The run did not exit yet. Kill it immediately." : "Send Ctrl+C; the run is killed if it does not exit within a few seconds."}>
      {meta.state === "stopping" ? <><Spinner size="sm" /> Force stop</> : <><Icon name="stop" size={small ? 13 : 14} /> Stop run</>}
    </button>
  );

  return (
    <div className="runview">
      <PageHeader
        back={{ href: "#/", label: "All runs" }}
        eyebrow={<>Run <span className="mono">{meta.id.slice(0, 12)}</span></>}
        title={<>{entry.title} <StatusPill state={meta.state} size="lg" /></>}
        subtitle={
          <div className="meta-row">
            <span><Icon name="clock" size={13} /> {formatDateTime(meta.started_at)}</span>
            {cfg["llm.model"] && <span><Icon name="sparkles" size={13} /> <code>{cfg["llm.model"]}</code></span>}
            {cfg["conn.host"] && <span><Icon name="target" size={13} /> <code>{cfg["conn.username"] ? `${cfg["conn.username"]}@` : ""}{cfg["conn.host"]}{cfg["conn.port"] ? `:${cfg["conn.port"]}` : ""}</code></span>}
            {result && <span className="meta-result"><Icon name="flag" size={13} /> result <b>{result}</b></span>}
            {meta.exit_code !== null && meta.exit_code !== 0 && <span className="bad-text"><Icon name="alert" size={13} /> exit code {meta.exit_code}</span>}
          </div>
        }
        actions={
          <>
            <button className="btn" onClick={() => onDuplicate(meta)} title="Open this run's configuration in the new-run form">
              <Icon name="copy" size={14} /> Duplicate
            </button>
            {stopButton()}
          </>
        }
      />
      {stopError && <Banner tone="error">Could not stop run: {stopError}</Banner>}

      <div className="kpis">
        <Kpi icon="clock" value={formatDuration(duration)} label="duration" />
        <Kpi icon="layers" value={rounds} label="rounds" />
        <Kpi icon="hash" value={(totals.inTok + totals.outTok).toLocaleString(LOCALE)} label="tokens"
          title={`${totals.inTok.toLocaleString(LOCALE)} input / ${totals.outTok.toLocaleString(LOCALE)} output`} />
        <Kpi icon="dollar" value={`$${totals.cost.toFixed(4)}`} label="cost" />
      </div>

      <div className="tabbar">
        <nav className="tabs" role="tablist">
          {TABS.map(([k, label, icon]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
              {k === "report" && report?.status === "generating" ? <Spinner size="sm" /> : <Icon name={icon} size={14} />}
              {label}
              {k === "steps" && totals.tools + totals.llm > 0 && <span className="tab-n">{totals.tools + totals.llm}</span>}
              {k === "report" && report?.status === "done" && <span className="tab-dot" aria-label="report available" />}
            </button>
          ))}
        </nav>
        <div className="tab-tools">
          {tab === "steps" && systemPrompt && (
            <button className="btn btn-ghost btn-xs" onClick={() => setTab("config")} title="The system prompt is shown in the Configuration tab">
              <Icon name="message" size={12} /> System prompt
            </button>
          )}
          {tab === "steps" && rows.length > 0 && (
            <>
              <label className="switch" title="Render Markdown in LLM answers and messages; off shows the raw text">
                <input type="checkbox" checked={markdown} onChange={(e) => setMarkdown(e.target.checked)} />
                <span className="switch-track" /> Markdown
              </label>
              <button className="btn btn-ghost btn-xs" onClick={() => setExpand((e) => ({ open: true, v: e.v + 1 }))}>Expand all</button>
              <button className="btn btn-ghost btn-xs" onClick={() => setExpand((e) => ({ open: false, v: e.v + 1 }))}>Collapse all</button>
            </>
          )}
          {tab === "console" && <CopyButton value={consoleText} label="Copy all" />}
          {running && (tab === "steps" || tab === "console") && (
            <label className="switch">
              <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
              <span className="switch-track" /> Follow live
            </label>
          )}
          {stopButton(true)}
        </div>
      </div>

      {tab === "steps" && (
        rows.length === 0 ? (
          <Empty icon={running ? "activity" : "terminal"} title={running ? "Waiting for the first step…" : "No structured log"}>
            {running ? <><Spinner size="sm" /> The agent is starting up.</> : <>This run produced no structured log. See the <button className="btn-link" onClick={() => setTab("console")}>Console</button>.</>}
          </Empty>
        ) : (
          <div className="timeline-layout">
            <div className="timeline" ref={paneRef} onScroll={running ? onPaneScroll : undefined}>
              {rows.map((r) => {
                if (r.kind !== "section") {
                  return <div key={r.key} className="loose-steps">{r.entries.map((s) => <Entry key={`${s.span_id}-${expand.v}`} span={s} expanded={expand.open} md={markdown} />)}</div>;
                }
                const no = r.no;
                return (
                  <details key={`${r.key}-${expand.v}`} id={`round-${r.key}`}
                    className={`round ${r.failed ? "is-failed" : ""} ${r.pending ? "is-pending" : ""}`}
                    open={expand.v === 0 || expand.open || r.pending}>
                    <summary className="round-head">
                      <span className="round-node">{r.pending ? <Spinner size="sm" /> : r.failed ? <Icon name="x" size={12} /> : no}</span>
                      <span className="round-title">{r.name}</span>
                      <span className="round-meta">
                        {r.pending && <span className="warn-text">in progress · </span>}
                        {plural(r.entries.length, "step")}
                        {r.seconds != null && ` · ${r.seconds.toFixed(1)}s`}
                        {r.failed && <span className="bad-text"> · failed</span>}
                      </span>
                      <Icon name="chevronDown" size={15} className="round-chevron" />
                    </summary>
                    <div className="round-body">
                      {r.failedSteps.length > 0 && <Banner tone="error">Failed: {r.failedSteps.join(", ")}. See the status message or the Console tab for details.</Banner>}
                      {r.entries.map((s) => <Entry key={`${s.span_id}-${expand.v}`} span={s} expanded={expand.open} md={markdown} />)}
                      {r.entries.length === 0 && r.failedSteps.length === 0 && <p className="dim small">No steps recorded in this round.</p>}
                    </div>
                  </details>
                );
              })}
            </div>
            {sections.length > 1 && (
              <aside className="round-index">
                <div className="eyebrow">Rounds</div>
                <ol>
                  {sections.map((r) => (
                    <li key={r.key}>
                      <button type="button" onClick={() => jumpToRound(r.key)} className={r.failed ? "is-failed" : r.pending ? "is-pending" : ""}>
                        <span className="ri-dot" />
                        <span className="ri-name">{r.pending ? "In progress" : `Round ${r.no}`}</span>
                        <span className="ri-n">{r.entries.length}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              </aside>
            )}
          </div>
        )
      )}

      {tab === "report" && <Report runId={runId} meta={meta} report={report} refresh={refreshReport} error={reportError} onJump={jumpToSpan} />}

      {tab === "console" && (
        <div className="term term-console">
          <div className="term-bar">
            <span className="term-dots"><i /><i /><i /></span>
            <span className="term-title">stdout / stderr</span>
            {running && <span className="term-live"><span className="chip-pulse" /> live</span>}
          </div>
          <pre ref={outRef} className="term-out">{consoleText || <span className="term-empty">(no output yet)</span>}</pre>
        </div>
      )}

      {tab === "config" && (
        <div className="config-stack">
        {systemPrompt && (
          <div className="card system-prompt">
            <details className="disclosure">
              <summary><Icon name="chevronRight" size={12} className="disclosure-chevron" /> System prompt
                <span className="dim small"> · {plural(systemPrompt.split("\n").length, "line")}</span>
              </summary>
              <div className="disclosure-body">
                <div className="copy-wrap"><CopyButton value={systemPrompt} /></div>
                <Pre className="soft" value={systemPrompt} />
              </div>
            </details>
          </div>
        )}
        <div className="card">
          <table className="kv">
            <tbody>
              {Object.entries(cfg).map(([k, v]) => (
                <tr key={k}>
                  <th>{k}</th>
                  <td>{v === "<secret>" ? <span className="tag tag-muted"><Icon name="key" size={11} /> hidden</span> : uploadLabel(v) !== null ? <><Icon name="file" size={11} /> {uploadLabel(v)} <span className="dim small">uploaded</span></> : String(v)}</td>
                </tr>
              ))}
              <tr><th>run id</th><td>{meta.id}</td></tr>
            </tbody>
          </table>
        </div>
        </div>
      )}
    </div>
  );
}

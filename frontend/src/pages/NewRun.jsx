import { useEffect, useMemo, useState } from "react";
import { getConnections, startRun } from "../api.js";
import Field, { uploadLabel } from "../Field.jsx";
import { MaturityBadge, UseCaseDetails, entryFor, groupByDomain, levelOf } from "../catalogue.jsx";
import { Banner, Empty, Icon, Loading, Spinner } from "../ui.jsx";
import { formatDateTime, plural, targetAddress } from "../util.js";

const STORAGE_KEY = "hbgpt-form-values"; // non-secret values are remembered between sessions

function loadSaved() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) ?? {}; } catch { return {}; }
}

// Top-level parameters that name the system under test (e.g. the web use cases' `host`). They have
// defaults in hackingBuddyGPT, but a run must never silently go against one, so they are always shown.
const TARGET_PARAMS = new Set(["host", "url", "base_url"]);
const isTarget = (p) => TARGET_PARAMS.has(p.name);

// "conn.host" -> group "conn"; target parameters join it; other parameters without a dot go into "general"
const groupOf = (name) => (TARGET_PARAMS.has(name) ? "conn" : name.includes(".") ? name.split(".")[0] : "general");
const GROUPS = {
  conn: { title: "Target", icon: "target", hint: "The system the agent attacks." },
  kali_conn: { title: "Kali machine", icon: "server", hint: "SSH login for the Kali host the agent runs its commands on, not for the target." },
  general: { title: "Options", icon: "sliders" },
  limits: { title: "Limits", icon: "clock" },
  log: { title: "Logging", icon: "file" },
};
const GROUP_ORDER = ["conn", "kali_conn", "general", "limits", "log"];

function groupParams(params) {
  const g = {};
  for (const p of params) (g[groupOf(p.name)] ??= []).push(p);
  return GROUP_ORDER.filter((k) => g[k]).concat(Object.keys(g).filter((k) => !GROUP_ORDER.includes(k))).map((k) => [k, g[k]]);
}

const isLlm = (p) => p.name.startsWith("llm.");
const isSet = (v) => (v ?? "") !== "";

function endpointHost(url) {
  if (!url) return "default endpoint";
  try { return new URL(url).host || url; } catch { return url; }
}

/* ---------- step bodies ---------- */

function UseCasePicker({ catalogue, useCases, value, onChange, onPickAndGo }) {
  const groups = groupByDomain(catalogue, useCases.map((u) => u.name));
  return (
    <div className="picker" role="radiogroup" aria-label="Use case">
      {groups.map((g) => (
        <div key={g.key} className="picker-group">
          <div className="eyebrow">{g.title}</div>
          <div className="picker-grid">
            {g.names.map((n) => {
              const e = entryFor(catalogue, n);
              const on = value === n;
              return (
                <button key={n} type="button" role="radio" aria-checked={on} className={`pick ${on ? "on" : ""}`}
                  onClick={() => onChange(n)} onDoubleClick={() => onPickAndGo(n)} title={n}>
                  <div className="pick-head">
                    <span className="pick-radio">{on && <Icon name="check" size={12} />}</span>
                    <span className="pick-title">{e.title}</span>
                    <MaturityBadge catalogue={catalogue} maturity={e.maturity} />
                  </div>
                  {e.summary && <p className="pick-sum">{e.summary}</p>}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function ConnectionPicker({ connections, value, onChange }) {
  if (!connections) return <Loading label="Loading connections…" />;
  if (!connections.length) {
    return (
      <Empty icon="plug" title="No LLM connection yet" action={
        <a className="btn btn-primary" href="#/connections"><Icon name="plus" size={14} /> Create a connection</a>
      }>Runs require a model endpoint and API key. Connections are configured once and reused across runs.</Empty>
    );
  }
  return (
    <div className="conn-picker" role="radiogroup" aria-label="LLM connection">
      {connections.map((c) => {
        const on = value === c.id;
        return (
          <button key={c.id} type="button" role="radio" aria-checked={on} className={`conn-pick ${on ? "on" : ""}`} onClick={() => onChange(c.id)}>
            <span className="pick-radio">{on && <Icon name="check" size={12} />}</span>
            <span className="conn-pick-text">
              <b>{c.name}</b>
              <code>{c.values["llm.model"]}</code>
            </span>
            <span className="conn-pick-ep mono">{endpointHost(c.values["llm.api_base"])}</span>
          </button>
        );
      })}
    </div>
  );
}

function Stepper({ steps, current, reachable, onGo }) {
  const idx = steps.findIndex((s) => s.key === current);
  return (
    <ol className="stepper">
      {steps.map((s, i) => {
        const state = i < idx ? "done" : i === idx ? "current" : "todo";
        const canGo = i !== idx && reachable(i);
        return (
          <li key={s.key} className={`stepper-item stepper-${state}`}>
            <button type="button" disabled={!canGo} onClick={() => onGo(s.key)} aria-current={state === "current" ? "step" : undefined}>
              <span className="stepper-dot">{state === "done" ? <Icon name="check" size={12} /> : i + 1}</span>
              <span className="stepper-label">{s.label}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/* ---------- wizard ---------- */

export default function NewRun({ useCases, catalogue, onStarted, prefill, initialUseCase }) {
  const [useCase, setUseCase] = useState(prefill?.use_case ?? initialUseCase ?? "");
  // secrets are never stored with a run, so they come back as "<secret>" and must be entered again
  const reusedSecrets = Object.entries(prefill?.config ?? {}).filter(([k, v]) => v === "<secret>" && !k.startsWith("llm.")).map(([k]) => k);
  const [values, setValues] = useState(() => ({
    ...loadSaved(),
    ...Object.fromEntries(Object.entries(prefill?.config ?? {}).filter(([k, v]) => v !== "<secret>" && !k.startsWith("llm."))),
  }));
  const [connections, setConnections] = useState(null);
  const [connectionId, setConnectionId] = useState(() => prefill ? (prefill.connection_id ?? "") : (localStorage.getItem("hbgpt-connection") ?? ""));
  // coming from a duplicate or a catalogue link means the use case is already chosen
  const [step, setStep] = useState(prefill || initialUseCase ? "review" : "usecase");
  const [targetLabel, setTargetLabel] = useState(prefill?.target_label ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [showAbout, setShowAbout] = useState(false);

  useEffect(() => {
    // also covers #/new/<UseCase> links to a use case that does not exist
    if (useCases.length && !useCases.some((u) => u.name === useCase)) {
      setUseCase(useCases.find((u) => u.name === "MinimalPrivEscLinux")?.name ?? useCases[0].name);
      setStep("usecase");
    }
  }, [useCases, useCase]);

  useEffect(() => { getConnections().then((r) => setConnections(r.connections)).catch(() => setConnections([])); }, []);
  useEffect(() => {
    if (connections && !connections.some((c) => c.id === connectionId)) setConnectionId(connections[0]?.id ?? "");
  }, [connections, connectionId]);

  const current = useCases.find((u) => u.name === useCase);
  const params = useMemo(() => (current?.parameters ?? []).filter((p) => !isLlm(p)), [current]);
  const usesLlm = (current?.parameters ?? []).some(isLlm);
  const required = params.filter((p) => p.required && p.type !== "bool");
  // shown in the setup step: required parameters, the target address, and what catalogue.yaml lists under
  // `show` for this use case; everything else stays under advanced options
  const shown = new Set(entryFor(catalogue, useCase).show ?? []);
  const primary = params.filter((p) => required.includes(p) || isTarget(p) || shown.has(p.name));
  const primaryGroups = useMemo(() => groupParams(primary), [primary.map((p) => p.name).join()]);
  const optional = params.filter((p) => !primary.includes(p));
  const optionalGroups = useMemo(() => groupParams(optional), [optional.map((p) => p.name).join()]);
  const missing = required.filter((p) => !isSet(values[p.name]));
  const connection = connections?.find((c) => c.id === connectionId);
  const changedOptional = optional.filter((p) => isSet(values[p.name]));
  // the value a parameter will actually run with: the entered one, else (for targets) the default
  const effective = (p) => (isSet(values[p.name]) ? values[p.name] : isTarget(p) && p.default !== null ? String(p.default) : "");
  // only this use case's parameters: values remembered from other use cases (e.g. conn.host) must not leak in
  const address = targetAddress(Object.fromEntries(params.map((p) => [p.name, effective(p)]).filter(([, v]) => isSet(v))));

  // minimal configuration: only show the steps that need a decision
  const steps = [
    { key: "usecase", label: "Use case", ok: !!current && !current.error },
    // a single connection is picked automatically and only shown in the review
    ...(usesLlm && connections?.length !== 1 ? [{ key: "model", label: "Model", ok: !!connection }] : []),
    ...(primary.length ? [{ key: "setup", label: "Setup", ok: missing.length === 0 }] : []),
    { key: "review", label: "Review", ok: true },
  ];
  const idx = Math.max(0, steps.findIndex((s) => s.key === step));
  const active = steps[idx];
  const isLast = idx === steps.length - 1;
  const reachable = (i) => steps.slice(0, i).every((s) => s.ok);
  const firstBlocked = steps.find((s) => !s.ok);
  const blocked = busy || !!firstBlocked;

  const set = (name, v) => setValues((old) => ({ ...old, [name]: v }));
  const go = (key) => { setError(null); setStep(key); window.scrollTo({ top: 0, behavior: "smooth" }); };

  async function launch() {
    if (blocked) return;
    setBusy(true);
    setError(null);
    try {
      const config = {};
      const toSave = {};
      for (const p of params) {
        const v = effective(p);
        if (!isSet(v)) continue;
        config[p.name] = p.type === "int" ? parseInt(v, 10) : p.type === "float" ? parseFloat(v) : v;
        if (!p.secret && isSet(values[p.name])) toSave[p.name] = v; // defaults are not remembered
      }
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadSaved(), ...toSave })); } catch {}
      try { localStorage.setItem("hbgpt-connection", connectionId); } catch {}
      onStarted(await startRun(useCase, config, usesLlm ? connectionId : undefined, targetLabel.trim() || undefined));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function next(e) {
    e?.preventDefault();
    if (isLast) return launch();
    if (active.ok) go(steps[idx + 1].key);
  }

  if (!useCases.length) return <Loading label="Loading use cases…" />;

  const entry = current && entryFor(catalogue, current.name);
  const level = entry && levelOf(catalogue, entry.maturity);
  const showValue = (p) => (p.secret ? "••••••••" : p.upload ? (uploadLabel(values[p.name]) ?? String(values[p.name])) : String(values[p.name]));

  return (
    <form onSubmit={next} className="wizard">
      <header className="wizard-head">
        {prefill && <a className="back" href={`#/runs/${prefill.id}`}><Icon name="arrowLeft" size={14} /> Back to run</a>}
        <div className="eyebrow">{prefill ? "Duplicate run" : "New run"}</div>
        <Stepper steps={steps} current={active.key} reachable={reachable} onGo={go} />
      </header>

      <div className="wizard-card">
        {active.key === "usecase" && (
          <>
            <div className="wizard-title">
              <h1>Select a use case</h1>
              <p>Determines the agent's objective. All other parameters have defaults.</p>
            </div>
            <UseCasePicker catalogue={catalogue} useCases={useCases} value={useCase} onChange={setUseCase}
              onPickAndGo={(n) => { setUseCase(n); go(steps[1].key); }} />
            {current && (
              <div className="about">
                <button type="button" className="about-toggle" onClick={() => setShowAbout((v) => !v)} aria-expanded={showAbout}>
                  <Icon name={showAbout ? "chevronDown" : "chevronRight"} size={14} />
                  About <b>{entry.title}</b> <code>{current.name}</code>
                </button>
                {showAbout && <UseCaseDetails catalogue={catalogue} name={current.name} description={current.description} />}
              </div>
            )}
            {level && level.tone !== "ok" && level.description && (
              <Banner tone={level.tone === "bad" ? "warn" : "info"}><MaturityBadge catalogue={catalogue} maturity={entry.maturity} /> {level.description}</Banner>
            )}
            {current?.error && <Banner tone="error">{current.error}</Banner>}
          </>
        )}

        {active.key === "model" && (
          <>
            <div className="wizard-title">
              <h1>Select an LLM connection</h1>
              <p>The model endpoint used by the agent. <a className="btn-link" href="#/connections">Manage connections <Icon name="arrowRight" size={12} /></a></p>
            </div>
            <ConnectionPicker connections={connections} value={connectionId} onChange={setConnectionId} />
          </>
        )}

        {active.key === "setup" && (
          <>
            <div className="wizard-title">
              <h1>Setup</h1>
              <p>
                {required.length > 0 && <>{plural(required.length, "parameter")} must be set. </>}
                Empty fields use the default shown as placeholder. Further options are available in the next step.
              </p>
            </div>
            {reusedSecrets.length > 0 && (
              <Banner tone="info">Secrets are not stored with runs and must be re-entered: {reusedSecrets.map((k) => <code key={k}>{k}</code>).reduce((a, b) => [a, ", ", b])}.</Banner>
            )}
            {primaryGroups.map(([group, ps], gi) => {
              const g = GROUPS[group] ?? { title: group, icon: "sliders" };
              return (
                <section key={group} className="setup-group">
                  <div className="eyebrow"><Icon name={g.icon} size={12} /> {g.title}</div>
                  {g.hint && <p className="dim small setup-hint">{g.hint}</p>}
                  <div className="fields fields-1 wizard-fields">
                    {ps.map((p, i) => (
                      <Field key={p.name} param={p} value={values[p.name]} onChange={(v) => set(p.name, v)} autoFocus={gi === 0 && i === 0} />
                    ))}
                  </div>
                </section>
              );
            })}
          </>
        )}

        {active.key === "review" && (
          <>
            <div className="wizard-title">
              <h1>Review configuration</h1>
              <p>{prefill ? `Prefilled from the run of ${formatDateTime(prefill.started_at)}.` : "Verify the configuration before starting the run."}</p>
            </div>

            <dl className="summary">
              <div>
                <dt>Use case</dt>
                <dd>{entry ? <>{entry.title} <MaturityBadge catalogue={catalogue} maturity={entry.maturity} /></> : "–"}</dd>
                <button type="button" className="btn-link" onClick={() => go("usecase")}>Change</button>
              </div>
              {usesLlm && (
                <div>
                  <dt>Model</dt>
                  <dd>{connection ? <><span>{connection.name}</span> <code>{connection.values["llm.model"]}</code></> : <span className="warn-text">none selected</span>}</dd>
                  {steps.some((s) => s.key === "model")
                    ? <button type="button" className="btn-link" onClick={() => go("model")}>Change</button>
                    : <a className="btn-link" href="#/connections">Manage</a>}
                </div>
              )}
              {primary.map((p) => (
                <div key={p.name}>
                  <dt className="mono">{p.name}</dt>
                  <dd>
                    {isSet(values[p.name]) ? <code>{showValue(p)}</code>
                      : p.required && p.type !== "bool" ? <span className="warn-text">missing</span>
                      : p.default !== null && p.default !== "" ? <><code>{String(p.default)}</code> <span className="dim small">default</span></>
                      : <span className="dim small">not set</span>}
                  </dd>
                  <button type="button" className="btn-link" onClick={() => go("setup")}>Change</button>
                </div>
              ))}
              <div>
                <dt><label htmlFor="target-label">Target label</label></dt>
                <dd>
                  <input id="target-label" className="input input-sm" autoComplete="off" spellCheck={false} value={targetLabel}
                    placeholder={address ? `optional · defaults to ${address}` : "optional"}
                    onChange={(e) => setTargetLabel(e.target.value)} />
                </dd>
                <span className="dim small" title="Runs are grouped by target on the dashboard. Set a label when several machines share one address, e.g. behind a proxy.">
                  <Icon name="info" size={13} />
                </span>
              </div>
            </dl>

            {optional.length > 0 && (
              <details className="advanced">
                <summary>
                  <Icon name="sliders" size={14} />
                  <span>Advanced options</span>
                  <span className="advanced-count">{changedOptional.length ? `${changedOptional.length} changed` : "all defaults"}</span>
                  <Icon name="chevronDown" size={14} className="advanced-chevron" />
                </summary>
                <div className="advanced-body">
                  <p className="dim small">Empty fields use hackingBuddyGPT's defaults, shown as placeholders.</p>
                  {optionalGroups.map(([group, ps]) => {
                    const g = GROUPS[group] ?? { title: group, icon: "sliders" };
                    return (
                      <div key={group} className="advanced-group">
                        <div className="eyebrow"><Icon name={g.icon} size={12} /> {g.title}</div>
                        <div className="fields">
                          {ps.map((p) => <Field key={p.name} param={p} value={values[p.name]} onChange={(v) => set(p.name, v)} />)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </details>
            )}

            {firstBlocked && (
              <Banner tone="warn">
                {firstBlocked.key === "setup" ? `${plural(missing.length, "required parameter")} not set.` : `${firstBlocked.label} is incomplete.`}{" "}
                <button type="button" className="btn-link" onClick={() => go(firstBlocked.key)}>Go to {firstBlocked.label.toLowerCase()}</button>
              </Banner>
            )}
            {error && <Banner tone="error">{error}</Banner>}
          </>
        )}

        <footer className="wizard-foot">
          {idx > 0
            ? <button type="button" className="btn btn-ghost" onClick={() => go(steps[idx - 1].key)}><Icon name="arrowLeft" size={14} /> Back</button>
            : <span />}
          {isLast ? (
            <button className="btn btn-primary btn-lg" disabled={blocked}>
              {busy ? <><Spinner size="sm" /> Starting…</> : <><Icon name="play" size={15} /> Start run</>}
            </button>
          ) : (
            <button className="btn btn-primary btn-lg" disabled={!active.ok}>
              Continue <Icon name="arrowRight" size={15} />
            </button>
          )}
        </footer>
      </div>

      <p className="wizard-note"><Icon name="shield" size={12} /> Secrets go to the backend only and are never stored in the browser.</p>
    </form>
  );
}

import { useCallback, useEffect, useState } from "react";
import { deleteConnection, getConnections, saveConnection, testConnection } from "../api.js";
import Field from "../Field.jsx";
import { Banner, Drawer, Empty, Icon, Loading, PageHeader, Spinner } from "../ui.jsx";
import { plural } from "../util.js";

function TestResult({ test }) {
  if (test.busy) return <div className="test-result is-busy"><Spinner size="sm" /> Testing connection…</div>;
  if (test.ok) {
    return (
      <Banner tone={test.warning ? "warn" : "ok"}>
        <b>{test.warning ?? "Connection works."}</b> {test.detail && `${test.detail}. `}
        <span className="dim">Checked via {test.method} in {test.seconds}s, {plural(test.tokens, "token")} used.</span>
      </Banner>
    );
  }
  return <Banner tone="error"><b>Test failed.</b> {test.error}</Banner>;
}

function endpoint(url) {
  if (!url) return "Default endpoint";
  try { return new URL(url).host || url; } catch { return url; }
}

export default function Connections() {
  const [data, setData] = useState(null);
  const [editing, setEditing] = useState(null); // {id|null, name, values, secrets}
  const [error, setError] = useState(null);
  const [test, setTest] = useState(null); // {busy, id?} | {ok, ..., id?} | {ok:false, error, id?}
  const [saving, setSaving] = useState(false);

  const params = data?.parameters ?? [];
  const toValues = (raw) => {
    const values = {};
    for (const p of params) {
      const v = raw[p.name];
      if (v === undefined || v === "") continue;
      values[p.name] = p.type === "int" ? parseInt(v, 10) : p.type === "float" ? parseFloat(v) : v;
    }
    return values;
  };

  const reload = () => getConnections().then(setData).catch((e) => setError(e.message));
  useEffect(() => { reload(); }, []);

  async function runTest(id, name, values) {
    setTest({ busy: true, id });
    try { setTest({ ...(await testConnection(id, name, values)), id }); }
    catch (err) { setTest({ ok: false, error: err.message, id }); }
  }

  async function save(e) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await saveConnection(editing.id, editing.name, toValues(editing.values));
      setEditing(null);
      setTest(null);
      reload();
    } catch (err) { setError(err.message); } finally { setSaving(false); }
  }

  const edit = (c) => {
    setTest(null);
    setError(null);
    setEditing({ id: c?.id ?? null, name: c?.name ?? "", values: { ...(c?.values ?? {}) }, secrets: c?.secrets_set ?? [] });
  };
  const close = useCallback(() => { setEditing(null); setTest(null); }, []);
  const missing = editing ? params.filter((p) => p.required && !editing.values[p.name] && !editing.secrets.includes(p.name)) : [];

  if (!data && !error) return <Loading label="Loading connections…" />;
  const connections = data?.connections ?? [];

  return (
    <div className="connections">
      <PageHeader eyebrow="Settings" title="LLM connections"
        subtitle="Saved model endpoints and API keys that runs and reports can use."
        actions={<button className="btn btn-primary" onClick={() => edit(null)}><Icon name="plus" size={14} /> New connection</button>} />

      {error && !editing && <Banner tone="error" onClose={() => setError(null)}>{error}</Banner>}

      {connections.length === 0 ? (
        <Empty icon="plug" title="No connections yet"
          action={<button className="btn btn-primary" onClick={() => edit(null)}><Icon name="plus" size={14} /> Create your first connection</button>}>
          A connection bundles a model name, an endpoint and an API key. Runs pick one when they start.
        </Empty>
      ) : (
        <div className="conn-grid">
          {connections.map((c) => (
            <article key={c.id} className="conn-card">
              <header>
                <div className="conn-icon"><Icon name="sparkles" size={18} /></div>
                <div className="grow">
                  <h3>{c.name}</h3>
                  <code>{c.values["llm.model"]}</code>
                </div>
              </header>
              <dl className="conn-meta">
                <div><dt><Icon name="server" size={12} /> Endpoint</dt><dd className="mono" title={c.values["llm.api_base"]}>{endpoint(c.values["llm.api_base"])}</dd></div>
                <div><dt><Icon name="key" size={12} /> Secrets</dt><dd>{c.secrets_set?.length ? <span className="ok-text">{c.secrets_set.length} stored</span> : <span className="dim">none</span>}</dd></div>
              </dl>
              {test?.id === c.id && <TestResult test={test} />}
              <footer>
                <button className="btn btn-sm" disabled={test?.busy} onClick={() => runTest(c.id, c.name, {})}>
                  <Icon name="zap" size={13} /> Test
                </button>
                <button className="btn btn-sm" onClick={() => edit(c)}><Icon name="edit" size={13} /> Edit</button>
                <button className="btn btn-sm btn-danger-ghost" aria-label={`Delete ${c.name}`}
                  onClick={() => confirm(`Delete "${c.name}"?`) && deleteConnection(c.id).then(reload).catch((e) => setError(e.message))}>
                  <Icon name="trash" size={13} />
                </button>
              </footer>
            </article>
          ))}
        </div>
      )}

      <p className="footnote"><Icon name="shield" size={13} /> API keys are stored on the backend machine in <code>backend/connections.json</code> (owner-only permissions) and are never sent back to the browser.</p>

      <Drawer open={!!editing} onClose={close}
        title={editing?.id ? "Edit connection" : "New connection"}
        subtitle={editing?.id ? "Stored secrets are kept unless you enter a new value." : "Point the agent at an LLM."}
        footer={editing && (
          <>
            <button type="button" className="btn" disabled={test?.busy} onClick={() => runTest(editing.id, editing.name, toValues(editing.values))}>
              <Icon name="zap" size={14} /> Test
            </button>
            <span className="grow" />
            <button type="button" className="btn btn-ghost" onClick={close}>Cancel</button>
            <button type="submit" form="conn-form" className="btn btn-primary" disabled={saving || !editing.name.trim() || missing.length > 0}>
              {saving ? <><Spinner size="sm" /> Saving…</> : "Save connection"}
            </button>
          </>
        )}>
        {editing && (
          <form id="conn-form" onSubmit={save} className="fields fields-1">
            <div className="field">
              <div className="field-head"><label htmlFor="cname">name</label><span className="field-req">required</span></div>
              <input id="cname" className="input" autoFocus value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Claude via OpenRouter" />
            </div>
            {params.map((p) => (
              <Field
                key={p.name}
                param={{ ...p, required: p.required && !editing.secrets.includes(p.name), description: editing.secrets.includes(p.name) ? "Stored. Leave empty to keep it." : p.description }}
                value={editing.values[p.name]}
                onChange={(v) => setEditing({ ...editing, values: { ...editing.values, [p.name]: v } })}
              />
            ))}
            {test && test.id === editing.id && <TestResult test={test} />}
            {error && <Banner tone="error">{error}</Banner>}
          </form>
        )}
      </Drawer>
    </div>
  );
}

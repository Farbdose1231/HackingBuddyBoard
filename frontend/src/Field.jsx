import { useRef, useState } from "react";
import { uploadFile } from "./api.js";
import { Icon, Spinner } from "./ui.jsx";

// Upload references look like "<id>:<label>" (see backend/app/uploads.py); only the label is shown.
export const uploadLabel = (value) => {
  const m = /^[0-9a-f]{12}:(.*)$/s.exec(String(value ?? ""));
  return m ? m[1] : null;
};

// A path parameter (SSH key, OpenAPI spec, …): the file is uploaded to the backend instead of typing a path.
function UploadInput({ id, param, value, onChange, autoFocus }) {
  const { accept, directory, hint } = param.upload;
  const inputRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [over, setOver] = useState(false);
  const label = uploadLabel(value);

  async function upload(fileList) {
    const files = Array.from(fileList ?? []);
    if (!files.length) return;
    setBusy(true);
    setError(null);
    try {
      let res = await uploadFile(files[0]);
      for (const f of files.slice(1)) res = await uploadFile(f, res.id);
      const text = res.files.length === 1 ? res.files[0] : `${res.files.length} files`;
      onChange(`${res.id}:${text}`);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <>
      <div
        className={`upload ${label ? "upload-set" : ""} ${over ? "upload-over" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); upload(directory ? e.dataTransfer.files : [e.dataTransfer.files[0]]); }}
      >
        <input ref={inputRef} id={id} type="file" className="upload-native" accept={accept || undefined}
          multiple={directory} onChange={(e) => upload(e.target.files)} />
        <Icon name={label ? "file" : "upload"} size={15} className="upload-icon" />
        <span className="upload-text">
          {busy ? <><Spinner size="sm" /> Uploading…</>
            : label ? <code title={label}>{label}</code>
            : value ? <span className="warn-text">{String(value)} (not an upload; choose the file again)</span>
            : <span className="dim">{hint || (directory ? "Choose files" : "Choose a file")} · or drop {directory ? "them" : "it"} here</span>}
        </span>
        <button type="button" className="btn btn-sm" autoFocus={autoFocus} disabled={busy} onClick={() => inputRef.current?.click()}>
          {label ? "Replace" : directory ? "Choose files…" : "Choose file…"}
        </button>
        {(label || value) && !busy && (
          <button type="button" className="btn btn-ghost btn-sm upload-clear" title="Remove" aria-label="Remove file" onClick={() => onChange("")}>
            <Icon name="x" size={13} />
          </button>
        )}
      </div>
      {error && <p className="field-help bad-text">{error}</p>}
    </>
  );
}

// "Load from file" for text fields: reads the file in the browser and puts its text into the field.
function LoadTextButton({ onLoad }) {
  const ref = useRef(null);
  return (
    <>
      <input ref={ref} type="file" className="upload-native" accept=".md,.markdown,.txt,text/*"
        onChange={async (e) => { const f = e.target.files?.[0]; if (f) onLoad(await f.text()); e.target.value = ""; }} />
      <button type="button" className="btn-link field-load" onClick={() => ref.current?.click()}>
        <Icon name="file" size={12} /> Load from file
      </button>
    </>
  );
}

// One generated form field for a hackingBuddyGPT parameter.
export default function Field({ param, value, onChange, autoFocus }) {
  const id = `f-${param.name}`;
  const label = param.name.includes(".") ? param.name.split(".").slice(1).join(".") : param.name;
  const hasDefault = param.default !== null && param.default !== "";
  let input;

  if (param.type === "bool") {
    const v = value ?? "";
    const opts = [["", `Default${param.default !== null ? ` · ${String(param.default)}` : ""}`], ["true", "On"], ["false", "Off"]];
    input = (
      <div className="seg" role="radiogroup" aria-labelledby={`${id}-l`}>
        {opts.map(([k, l]) => (
          <button key={k} type="button" role="radio" aria-checked={v === k} className={v === k ? "on" : ""} onClick={() => onChange(k)}>{l}</button>
        ))}
      </div>
    );
  } else if (param.upload) {
    input = <UploadInput id={id} param={param} value={value} onChange={onChange} autoFocus={autoFocus} />;
  } else if (param.choices) {
    input = (
      <select id={id} autoFocus={autoFocus} className="input" value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        {!param.choices.some((c) => c.value === "") && (
          <option value="">{hasDefault ? `Default · ${String(param.default)}` : "Default"}</option>
        )}
        {param.choices.map((c) => (
          <option key={c.value} value={c.value}>{c.label}</option>
        ))}
      </select>
    );
  } else if (param.multiline) {
    input = (
      <textarea
        id={id}
        autoFocus={autoFocus}
        className="input textarea"
        rows={4}
        autoComplete="off"
        spellCheck={false}
        value={value ?? ""}
        placeholder={hasDefault ? String(param.default) : ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    input = (
      <input
        id={id}
        autoFocus={autoFocus}
        className="input"
        type={param.secret ? "password" : param.type === "int" || param.type === "float" ? "number" : "text"}
        step={param.type === "float" ? "any" : undefined}
        autoComplete="off"
        spellCheck={false}
        value={value ?? ""}
        placeholder={hasDefault ? String(param.default) : param.secret ? "••••••••" : ""}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }

  const set = (value ?? "") !== "";
  return (
    <div className={`field ${set ? "field-set" : ""}`}>
      <div className="field-head">
        <label id={`${id}-l`} htmlFor={param.type === "bool" ? undefined : id}>{label}</label>
        {param.required && <span className="field-req">required</span>}
        {param.secret && <span className="field-secret" title="Sent to the backend only">secret</span>}
        {param.multiline && <LoadTextButton onLoad={onChange} />}
        <span className="field-type">{param.upload ? (param.upload.directory ? "files" : "file") : param.type}</span>
      </div>
      {input}
      {param.description && <p className="field-help">{param.description}</p>}
    </div>
  );
}

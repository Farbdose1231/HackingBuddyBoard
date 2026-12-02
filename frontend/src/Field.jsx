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
        <span className="field-type">{param.type}</span>
      </div>
      {input}
      {param.description && <p className="field-help">{param.description}</p>}
    </div>
  );
}

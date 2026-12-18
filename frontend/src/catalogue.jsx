// Helpers around catalogue.yaml (maturity levels, domains, use-case descriptions).

const EMPTY = { levels: {}, domains: {}, use_cases: {}, problems: [] };
export const catalogueOrEmpty = (c) => c ?? EMPTY;

export function entryFor(catalogue, name) {
  return catalogueOrEmpty(catalogue).use_cases[name]
    ?? { title: name, maturity: "unclassified", domain: null, summary: "", details: "", requires: [], limitations: [], show: [] };
}

export function levelOf(catalogue, maturity) {
  return catalogueOrEmpty(catalogue).levels[maturity] ?? { label: maturity, tone: "muted", description: "" };
}

export function MaturityBadge({ catalogue, maturity }) {
  const level = levelOf(catalogue, maturity);
  return <span className={`tag tag-${level.tone}`} title={level.description}>{level.label}</span>;
}

// Groups use-case names by domain (in the order of catalogue.yaml), "Other" last.
export function groupByDomain(catalogue, names) {
  const c = catalogueOrEmpty(catalogue);
  const order = Object.keys(c.domains);
  const groups = new Map();
  for (const name of names) {
    const d = entryFor(c, name).domain;
    const key = d && order.includes(d) ? d : "__other";
    (groups.get(key) ?? groups.set(key, []).get(key)).push(name);
  }
  const levelOrder = (n) => c.levels[entryFor(c, n).maturity]?.order ?? 99;
  return [...order, "__other"].filter((k) => groups.has(k)).map((k) => ({
    key: k,
    title: k === "__other" ? "Other" : c.domains[k],
    names: groups.get(k).sort((a, b) => levelOrder(a) - levelOrder(b) || a.localeCompare(b)),
  }));
}

function Paragraphs({ text }) {
  if (!text) return null;
  return text.split(/\n\s*\n/).map((p, i) => <p key={i}>{p}</p>);
}

function ListBlock({ title, items, tone }) {
  if (!items?.length) return null;
  return (
    <div className={`uc-list uc-list-${tone}`}>
      <h4>{title}</h4>
      <ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  );
}

// Full description of one use case.
export function UseCaseDetails({ catalogue, name, description }) {
  const e = entryFor(catalogue, name);
  return (
    <div className="uc-details">
      <Paragraphs text={e.details} />
      {!e.details && description && <p>{description}</p>}
      {(e.requires?.length > 0 || e.limitations?.length > 0) && (
        <div className="uc-lists">
          <ListBlock title="Requires" items={e.requires} tone="req" />
          <ListBlock title="Known limitations" items={e.limitations} tone="lim" />
        </div>
      )}
    </div>
  );
}

import { useMemo, useState } from "react";
import { MaturityBadge, UseCaseDetails, catalogueOrEmpty, entryFor, groupByDomain } from "../catalogue.jsx";
import { Empty, Icon, Loading, PageHeader } from "../ui.jsx";
import { navigate, plural } from "../util.js";

function UseCaseCard({ catalogue, name, description }) {
  const [open, setOpen] = useState(false);
  const e = entryFor(catalogue, name);
  const tone = catalogueOrEmpty(catalogue).levels[e.maturity]?.tone ?? "muted";
  const hasMore = e.details || e.requires?.length || e.limitations?.length || description;
  return (
    <article className={`uc-card tone-${tone}`}>
      <header>
        <div className="uc-title-row">
          <h3>{e.title}</h3>
          <MaturityBadge catalogue={catalogue} maturity={e.maturity} />
        </div>
        <code className="uc-name">{name}</code>
      </header>
      {e.summary && <p className="uc-summary">{e.summary}</p>}
      {open && <UseCaseDetails catalogue={catalogue} name={name} description={description} />}
      <footer>
        {hasMore ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
            <Icon name={open ? "chevronDown" : "chevronRight"} size={14} /> {open ? "Less" : "Details"}
          </button>
        ) : <span />}
        <button type="button" className="btn btn-sm" onClick={() => navigate(`/new/${encodeURIComponent(name)}`)}>
          <Icon name="play" size={12} /> Start run
        </button>
      </footer>
    </article>
  );
}

export default function Catalogue({ catalogue, useCases }) {
  const c = catalogueOrEmpty(catalogue);
  const [levelFilter, setLevelFilter] = useState(null);
  const [showProblems, setShowProblems] = useState(false);
  const descriptions = useMemo(() => Object.fromEntries(useCases.map((u) => [u.name, u.description])), [useCases]);

  if (!catalogue) return <Loading label="Loading catalogue…" />;

  const names = useCases.map((u) => u.name).filter((n) => !levelFilter || entryFor(c, n).maturity === levelFilter);
  const levels = Object.entries(c.levels).sort(([, a], [, b]) => a.order - b.order);
  const counts = {};
  for (const u of useCases) { const m = entryFor(c, u.name).maturity; counts[m] = (counts[m] ?? 0) + 1; }

  return (
    <div className="catalogue">
      <PageHeader eyebrow="Catalogue" title="Capabilities"
        subtitle={`${plural(useCases.length, "use case")} this installation can run, and how mature each one is.`} />

      <div className="levels">
        {levels.filter(([k]) => counts[k] || k !== "unclassified").map(([k, lv]) => (
          <button key={k} type="button" className={`level tone-${lv.tone} ${levelFilter === k ? "on" : ""}`}
            onClick={() => setLevelFilter(levelFilter === k ? null : k)} aria-pressed={levelFilter === k}>
            <div className="level-top">
              <MaturityBadge catalogue={c} maturity={k} />
              <span className="level-n">{counts[k] ?? 0}</span>
            </div>
            <p>{lv.description}</p>
          </button>
        ))}
      </div>
      {levelFilter && (
        <p className="filter-note">
          Showing only <b>{c.levels[levelFilter]?.label}</b>.{" "}
          <button className="btn-link" onClick={() => setLevelFilter(null)}>Show all</button>
        </p>
      )}

      {groupByDomain(c, names).map((g) => (
        <section key={g.key} className="domain">
          <h2 className="domain-title">{g.title} <span>{g.names.length}</span></h2>
          <div className="uc-grid">
            {g.names.map((n) => <UseCaseCard key={n} catalogue={c} name={n} description={descriptions[n]} />)}
          </div>
        </section>
      ))}
      {names.length === 0 && <Empty icon="book" title="Nothing at this level" />}

      {c.problems.length > 0 && (
        <div className="cat-problems">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowProblems((v) => !v)}>
            <Icon name="alert" size={14} /> {plural(c.problems.length, "issue")} in the catalogue file
            <Icon name={showProblems ? "chevronDown" : "chevronRight"} size={14} />
          </button>
          {showProblems && (
            <div className="card cat-problems-body">
              <ul>{c.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
              <p className="dim small">Edit <code>{c.file}</code> and reload this page.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

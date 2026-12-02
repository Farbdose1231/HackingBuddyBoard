import { useCallback, useEffect, useState } from "react";
import { getCatalogue, getUseCases, listRuns } from "./api.js";
import { isActive, navigate, parseRoute } from "./util.js";
import { Banner, Icon, Logo } from "./ui.jsx";
import Dashboard from "./pages/Dashboard.jsx";
import NewRun from "./pages/NewRun.jsx";
import RunView from "./pages/RunView.jsx";
import Catalogue from "./pages/Catalogue.jsx";
import Connections from "./pages/Connections.jsx";

function useRoute() {
  const [route, setRoute] = useState(parseRoute);
  useEffect(() => {
    const on = () => { setRoute(parseRoute()); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export function useNow(intervalMs) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// Light/dark: follows the OS until the user picks one with the toggle.
function useTheme() {
  const [choice, setChoice] = useState(() => localStorage.getItem("hbgpt-theme"));
  const [system, setSystem] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = (e) => setSystem(e.matches ? "dark" : "light");
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const theme = choice ?? system;
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    setChoice(next);
    try { localStorage.setItem("hbgpt-theme", next); } catch {}
  };
  return [theme, toggle];
}

const NAV = [
  { page: "runs", href: "#/", label: "Runs", icon: "activity", match: ["runs", "run"] },
  { page: "catalogue", href: "#/catalogue", label: "Capabilities", icon: "book", match: ["catalogue"] },
  { page: "connections", href: "#/connections", label: "Connections", icon: "plug", match: ["connections"] },
];

export default function App() {
  const route = useRoute();
  const [theme, toggleTheme] = useTheme();
  const [useCases, setUseCases] = useState([]);
  const [runs, setRuns] = useState(null);
  const [catalogue, setCatalogue] = useState(null);
  const [prefill, setPrefill] = useState(null); // run whose config is being duplicated
  const [error, setError] = useState(null);
  const now = useNow(5000);

  const refreshRuns = useCallback(
    () => listRuns().then((r) => { setRuns(r); setError(null); }).catch((e) => setError(`Cannot reach the backend: ${e.message}`)),
    []
  );

  useEffect(() => {
    getUseCases().then(setUseCases).catch((e) => setError(`Cannot reach the backend: ${e.message}`));
    refreshRuns();
  }, [refreshRuns]);

  // catalogue.yaml is edited by hand, so fetch it again whenever a page opens
  useEffect(() => { getCatalogue().then(setCatalogue).catch(() => {}); }, [route.page]);

  // keep the run list fresh while something is running
  const live = (runs ?? []).filter((r) => isActive(r.state)).length;
  useEffect(() => {
    if (!live) return;
    const t = setInterval(refreshRuns, 3000);
    return () => clearInterval(t);
  }, [live, refreshRuns]);

  const duplicate = (run) => { setPrefill(run); navigate("/new"); };
  const newRun = () => { setPrefill(null); navigate("/new"); };

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <a className="brand" href="#/">
            <Logo />
            <span className="brand-name">hackingBuddy<b>GPT</b></span>
          </a>
          <nav className="mainnav">
            {NAV.map((n) => (
              <a key={n.page} href={n.href} className={n.match.includes(route.page) ? "on" : ""}>
                <Icon name={n.icon} size={15} /> <span className="mainnav-label">{n.label}</span>
                {n.page === "runs" && live > 0 && <span className="nav-live" title={`${live} running`}>{live}</span>}
              </a>
            ))}
          </nav>
          <div className="topbar-actions">
            <button className="icon-btn" onClick={toggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
              aria-label="Toggle colour theme">
              <Icon name={theme === "dark" ? "sun" : "moon"} />
            </button>
            <button className="btn btn-primary" onClick={newRun} disabled={route.page === "new" && !prefill}>
              <Icon name="plus" size={15} /> New run
            </button>
          </div>
        </div>
      </header>

      <main className="page">
        {error && <Banner tone="error" onClose={() => setError(null)}>{error}</Banner>}
        {route.page === "connections" ? (
          <Connections />
        ) : route.page === "catalogue" ? (
          <Catalogue catalogue={catalogue} useCases={useCases} />
        ) : route.page === "run" ? (
          <RunView key={route.id} runId={route.id} initialTab={route.tab} catalogue={catalogue}
            onChange={refreshRuns} onDuplicate={duplicate} />
        ) : route.page === "new" ? (
          <NewRun
            key={prefill?.id ?? route.useCase ?? "new"}
            prefill={prefill}
            initialUseCase={route.useCase}
            useCases={useCases}
            catalogue={catalogue}
            onStarted={(run) => { setPrefill(null); refreshRuns(); navigate(`/runs/${run.id}`); }}
          />
        ) : (
          <Dashboard runs={runs} catalogue={catalogue} now={now} onNewRun={newRun} onChange={refreshRuns} />
        )}
      </main>
    </div>
  );
}

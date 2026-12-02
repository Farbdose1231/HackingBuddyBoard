// Small shared helpers (no dependencies).

// All dates, times and numbers are shown in Austrian format with a 24-hour clock.
export const LOCALE = "de-AT";
export const formatDateTime = (epochSeconds) =>
  new Date(epochSeconds * 1000).toLocaleString(LOCALE, { dateStyle: "medium", timeStyle: "medium", hour12: false });
export const formatDate = (epochSeconds) => new Date(epochSeconds * 1000).toLocaleDateString(LOCALE);

export const isActive = (state) => state === "running" || state === "stopping";

export function formatDuration(seconds) {
  if (seconds == null || !isFinite(seconds)) return "–";
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m) return `${m}m ${String(r).padStart(2, "0")}s`;
  return `${r}s`;
}

export function relativeTime(epochSeconds, now = Date.now() / 1000) {
  const d = now - epochSeconds;
  if (d < 45) return "just now";
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  if (d < 7 * 86400) return `${Math.round(d / 86400)} d ago`;
  return formatDate(epochSeconds);
}

// Strips ANSI escape sequences and resolves carriage-return progress lines in console output.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g;
export function cleanConsole(text) {
  return text
    .replace(ANSI, "")
    .split("\n")
    .map((line) => (line.includes("\r") ? line.split("\r").filter(Boolean).pop() ?? "" : line))
    .join("\n");
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// Hash routing: #/ (runs), #/new[/<UseCase>], #/catalogue, #/connections, #/runs/<id>[/<tab>]
export function parseRoute(hash = window.location.hash) {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "connections") return { page: "connections" };
  if (parts[0] === "catalogue") return { page: "catalogue" };
  if (parts[0] === "new") return { page: "new", useCase: parts[1] ? decodeURIComponent(parts[1]) : undefined };
  if (parts[0] === "runs" && parts[1]) return { page: "run", id: parts[1], tab: parts[2] };
  return { page: "runs" };
}
export const navigate = (path) => { window.location.hash = path; };

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// What a run attacked: host:port by default, or the run's manual label (e.g. several boxes behind one proxy address).
export function targetAddress(cfg = {}) {
  if (cfg["conn.host"]) return `${cfg["conn.host"]}${cfg["conn.port"] ? `:${cfg["conn.port"]}` : ""}`;
  return cfg.host ?? cfg.url ?? cfg.base_url ?? null;
}
export function targetOf(run) {
  const address = targetAddress(run.config);
  const label = run.target_label || null;
  return { key: label ? `label:${label}` : address ? `addr:${address}` : "none", name: label ?? address ?? "No target", address, label };
}

export const formatTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n ?? 0));
export const modelName = (m) => m?.split("/").pop() ?? null;

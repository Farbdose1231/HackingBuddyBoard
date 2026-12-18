async function request(path, options) {
  const res = await fetch(path, options);
  if (res.ok && !(res.headers.get("content-type") ?? "").includes("json")) {
    throw new Error(`${path} did not return JSON (is the backend up to date?)`);
  }
  if (!res.ok) {
    let detail = res.statusText;
    try { detail = (await res.json()).detail ?? detail; } catch {}
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return res.json();
}

export const getUseCases = () => request("/api/use-cases");
export const getCatalogue = () => request("/api/catalogue");
export const listRuns = () => request("/api/runs");
const json = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
export const getConnections = () => request("/api/connections");
export const saveConnection = (id, name, values) =>
  request(id ? `/api/connections/${id}` : "/api/connections", json(id ? "PUT" : "POST", { name, values }));
export const deleteConnection = (id) => request(`/api/connections/${id}`, { method: "DELETE" });
export const startRun = (use_case, config, connection_id, target_label) =>
  request("/api/runs", json("POST", { use_case, config, connection_id, target_label }));
export const setTargetLabel = (id, target_label) => request(`/api/runs/${id}`, json("PATCH", { target_label }));
export const stopRun = (id) => request(`/api/runs/${id}/stop`, { method: "POST" });
export const eventsUrl = (id) => `/api/runs/${id}/events`;
export const getReport = (id) => request(`/api/runs/${id}/report`);
export const createReport = (id, connection_id) => request(`/api/runs/${id}/report`, json("POST", { connection_id }));
export const reportMarkdownUrl = (id) => `/api/runs/${id}/report.md`;
export const testConnection = (id, name, values) =>
  request("/api/connections/test", json("POST", { id, name, values }));
// Upload a file for a path parameter: a new upload, or (with uploadId) one more file of a folder upload.
export const uploadFile = (file, uploadId) =>
  request(`/api/uploads${uploadId ? `/${uploadId}` : ""}?name=${encodeURIComponent(file.name)}`, {
    method: "POST", headers: { "content-type": "application/octet-stream" }, body: file,
  });

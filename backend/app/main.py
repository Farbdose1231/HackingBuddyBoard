from . import config  # noqa: F401  (must be imported first: sets up PYTHONPATH)

import json
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .catalogue import Catalogue
from .file_params import augment_schema
from .llm_test import test_connection
from .report import SUCCESS_STATE, ReportGenerator, run_outcome, to_markdown
from .connections import ConnectionStore
from .runs import RunManager, seal_inherited_sockets
from .schema import build_schema
from .stats import RunStats
from .uploads import MAX_FILE_SIZE, UploadStore

uploads = UploadStore(config.UPLOADS_DIR)
manager = RunManager(config.RUNS_DIR, uploads)
reports = ReportGenerator(config.RUNS_DIR)
stats = RunStats(config.RUNS_DIR)
AUTO_REPORT = True  # generate a report automatically when a run ends successfully


@asynccontextmanager
async def lifespan(_app):
    seal_inherited_sockets()  # so runs can't inherit (and later squat on) the server's listening socket
    await manager.adopt_orphans()  # runs that outlived a previous backend process (e.g. --reload)
    yield


app = FastAPI(title="hackingBuddyGPT Web UI", lifespan=lifespan)
connections = ConnectionStore(config.BACKEND_DIR / "connections.json")
_schema = {uc["name"]: uc for uc in augment_schema(build_schema())}
catalogue = Catalogue(config.BACKEND_DIR / "catalogue.yaml")


def _llm_params() -> list[dict]:
    """The llm.* parameters (same for every use case that talks to an LLM)."""
    for uc in _schema.values():
        params = [p for p in uc["parameters"] if p["name"].startswith("llm.")]
        if params:
            return params
    return []


def _secret_keys() -> set[str]:
    return {p["name"] for p in _llm_params() if p["secret"]}


class ConnectionRequest(BaseModel):
    name: str
    values: dict[str, str | int | float | bool | None] = {}


class ConnectionTestRequest(ConnectionRequest):
    id: str | None = None  # when editing: fall back to the stored secrets


class ReportRequest(BaseModel):
    connection_id: str | None = None  # default: the connection the run used


async def _auto_report(run_id: str, meta: dict) -> None:
    if not AUTO_REPORT or not meta.get("connection_id"):
        return
    if run_outcome(config.RUNS_DIR / run_id) != SUCCESS_STATE:
        return
    try:
        values = connections.get(meta["connection_id"])["values"]
    except KeyError:
        return  # connection was deleted; the user can still generate the report with another one
    await reports.generate(run_id, meta, values)


manager.on_finished = _auto_report


class StartRequest(BaseModel):
    use_case: str
    connection_id: str | None = None
    config: dict[str, str | int | float | bool | None] = {}
    target_label: str | None = None


@app.get("/api/use-cases")
def use_cases():
    return list(_schema.values())


@app.get("/api/catalogue")
def get_catalogue():
    """Maturity levels, domains and the human-written description of every use case (see catalogue.yaml)."""
    return catalogue.build({name: [p["name"] for p in uc["parameters"]] for name, uc in _schema.items()})


@app.post("/api/runs")
async def start_run(req: StartRequest):
    if req.use_case not in _schema:
        raise HTTPException(404, f"Unknown use case {req.use_case}")
    cfg = dict(req.config)
    if req.connection_id:
        try:
            saved = connections.get(req.connection_id)["values"]
        except KeyError:
            raise HTTPException(404, "Unknown connection")
        known = {p["name"] for p in _schema[req.use_case]["parameters"]}
        cfg = {**{k: v for k, v in saved.items() if k in known}, **cfg}
    try:
        return await manager.start(req.use_case, cfg, _schema[req.use_case], req.connection_id,
                                   (req.target_label or "").strip() or None)
    except ValueError as e:
        raise HTTPException(422, str(e))


async def _read_body(request: Request) -> bytes:
    if int(request.headers.get("content-length") or 0) > MAX_FILE_SIZE:
        raise HTTPException(413, f"File is larger than {MAX_FILE_SIZE // (1024 * 1024)} MiB")
    data = await request.body()
    if not data:
        raise HTTPException(422, "The file is empty")
    return data


@app.post("/api/uploads")
async def create_upload(request: Request, name: str):
    """Store a file for a path parameter (raw request body, file name in ?name=). Returns {id, files}."""
    try:
        return uploads.add(None, name, await _read_body(request))
    except ValueError as e:
        raise HTTPException(413, str(e))


@app.post("/api/uploads/{upload_id}")
async def add_to_upload(upload_id: str, request: Request, name: str):
    """Add another file to an upload (parameters that take a folder)."""
    try:
        return uploads.add(upload_id, name, await _read_body(request))
    except KeyError:
        raise HTTPException(404, "Unknown upload")
    except ValueError as e:
        raise HTTPException(413, str(e))


@app.get("/api/connections")
def list_connections():
    return {"parameters": _llm_params(), "connections": connections.list(_secret_keys())}


@app.post("/api/connections")
def create_connection(req: ConnectionRequest):
    try:
        return connections.upsert(None, req.name, req.values, _secret_keys())
    except ValueError as e:
        raise HTTPException(422, str(e))


@app.post("/api/connections/test")
async def test_connection_values(req: ConnectionTestRequest):
    """Reachability check of the given (possibly unsaved) values; unset values fall back to the stored connection."""
    values = {k: v for k, v in req.values.items() if v not in (None, "")}
    if req.id:
        try:
            stored = connections.get(req.id)["values"]
        except KeyError:
            raise HTTPException(404, "Unknown connection")
        values = {**stored, **values}
    if any(not k.startswith("llm.") for k in values):
        raise HTTPException(422, "Only llm.* parameters are allowed")
    return await test_connection(values)


@app.put("/api/connections/{cid}")
def update_connection(cid: str, req: ConnectionRequest):
    try:
        return connections.upsert(cid, req.name, req.values, _secret_keys())
    except KeyError:
        raise HTTPException(404, "Unknown connection")
    except ValueError as e:
        raise HTTPException(422, str(e))


@app.delete("/api/connections/{cid}")
def delete_connection(cid: str):
    try:
        connections.delete(cid)
    except KeyError:
        raise HTTPException(404, "Unknown connection")
    return {"ok": True}


@app.get("/api/runs")
def list_runs():
    """All runs, newest first, each with a `stats` block (outcome, steps, context fill) read from its log."""
    return [{**m, "stats": stats.summary(m)} for m in manager.list()]


class RunPatch(BaseModel):
    target_label: str | None = None  # groups runs on the dashboard instead of host:port (e.g. behind a proxy)


@app.patch("/api/runs/{run_id}")
async def patch_run(run_id: str, req: RunPatch):  # async: on the event loop like the run watchers, so meta writes never interleave
    try:
        return manager.set_label(run_id, (req.target_label or "").strip() or None)
    except KeyError:
        raise HTTPException(404, "Unknown run")


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    try:
        return manager.get(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")


@app.post("/api/runs/{run_id}/stop")
async def stop_run(run_id: str):  # async: stopping schedules escalation tasks on the event loop
    try:
        return await manager.stop(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")


@app.get("/api/runs/{run_id}/report")
def get_report(run_id: str):
    """The run's LLM-written report; ``{"status": "none"}`` if there is none yet."""
    try:
        manager.get(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")
    return reports.get(run_id) or {"status": "none"}


@app.post("/api/runs/{run_id}/report")
async def create_report(run_id: str, req: ReportRequest):
    """(Re)generates the report in the background; poll GET …/report for the result."""
    try:
        meta = manager.get(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")
    if meta["state"] in ("running", "stopping"):
        raise HTTPException(409, "The run is still active")
    if run_id in reports.active:
        raise HTTPException(409, "A report is already being generated")
    cid = req.connection_id or meta.get("connection_id")
    if not cid:
        raise HTTPException(422, "Choose an LLM connection for the report")
    try:
        values = connections.get(cid)["values"]
    except KeyError:
        raise HTTPException(404, "Unknown connection (it may have been deleted); choose another one")
    manager._spawn(reports.generate(run_id, meta, values))
    return {"status": "generating"}


@app.get("/api/runs/{run_id}/report.md")
def report_markdown(run_id: str):
    try:
        manager.get(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")
    rep = reports.get(run_id)
    if not rep or rep.get("status") != "done":
        raise HTTPException(404, "No report for this run")
    return PlainTextResponse(to_markdown(rep), media_type="text/markdown",
                             headers={"Content-Disposition": f'attachment; filename="report-{run_id}.md"'})


@app.get("/api/runs/{run_id}/events")
async def run_events(run_id: str):
    """Server-sent events: `output` (console text), `span` (structured log entry), `state` (run metadata)."""
    try:
        manager.get(run_id)
    except KeyError:
        raise HTTPException(404, "Unknown run")

    async def stream():
        async for kind, payload in manager.events(run_id):
            yield f"event: {kind}\ndata: {json.dumps(payload)}\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"})


# Serve the built frontend if present (production); in development Vite serves it and proxies /api.
if config.FRONTEND_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=config.FRONTEND_DIST / "assets"), name="assets")

    @app.get("/{path:path}")
    def spa(path: str):
        if path.startswith("api/"):  # unknown API route: a real 404, not the frontend's index.html
            raise HTTPException(404, f"Unknown API endpoint /{path}")
        f = config.FRONTEND_DIST / path
        return FileResponse(f if f.is_file() else config.FRONTEND_DIST / "index.html")

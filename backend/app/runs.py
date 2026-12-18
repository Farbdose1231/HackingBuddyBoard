"""Starts hackingBuddyGPT runs as subprocesses and exposes their output.

Every run gets its own directory ``runs/<id>/`` which is used as the working directory of the
process, so hackingBuddyGPT's default ``logs/`` folder ends up inside it:

    runs/<id>/meta.json    run metadata (use case, non-secret config, state, timestamps)
    runs/<id>/output.log   combined stdout/stderr
    runs/<id>/logs/*.jsonl the structured OpenTelemetry/GenAI log written by hackingBuddyGPT

Secrets are handed to the process through environment variables (hackingBuddyGPT reads those too),
so they never appear in the process list or on disk.
"""
import asyncio
import fcntl
import json
import os
import shutil
import signal
import stat
import sys
import time
import uuid
from pathlib import Path

from . import config, file_params
from .uploads import UploadStore

# hackingBuddyGPT only flags some credentials as secret (e.g. not conn.password), so also go by name
SECRET_WORDS = ("password", "passwd", "api_key", "token", "secret")
STOP_GRACE = 10  # seconds a run gets to react to Ctrl+C before it is terminated


def seal_inherited_sockets() -> None:
    """Mark every inherited socket fd close-on-exec so run subprocesses don't inherit it.

    ``uvicorn --reload`` hands the listening socket to the worker with close-on-exec
    *cleared* (``set_inheritable(True)``). CPython's ``posix_spawn`` fast path can only
    drop fds that already carry ``O_CLOEXEC``, so ``close_fds=True`` does not close it and
    a run would inherit the socket on port 8000. If that run then outlives the backend it
    keeps the port open, and the next ``./dev.sh`` serves a backend nothing can reach
    (the UI hangs on "Loading runs…"). Re-arming close-on-exec is safe: it changes only
    what children inherit, never the server's own use of the socket.
    """
    for name in os.listdir("/proc/self/fd"):
        try:
            fd = int(name)
        except ValueError:
            continue
        if fd < 3:  # keep stdin/stdout/stderr
            continue
        try:
            if not stat.S_ISSOCK(os.fstat(fd).st_mode):
                continue
            flags = fcntl.fcntl(fd, fcntl.F_GETFD)
            fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
        except OSError:
            pass  # fd closed between listing and inspecting, or not fcntl-able


class RunManager:
    def __init__(self, runs_dir: Path, uploads: UploadStore | None = None):
        self.runs_dir = runs_dir
        self.uploads = uploads or UploadStore(config.UPLOADS_DIR)
        self.runs_dir.mkdir(parents=True, exist_ok=True)
        self.procs: dict[str, asyncio.subprocess.Process] = {}
        self.orphans: dict[str, int] = {}  # run id -> pid of runs started by a previous backend process
        self._tasks: set[asyncio.Task] = set()
        # async callback(run_id, meta) awaited once a run has ended (e.g. to generate its report)
        self.on_finished = None
        self._mark_orphans()

    # ------------------------------------------------------------------ metadata
    def _dir(self, run_id: str) -> Path:
        if not run_id.isalnum():
            raise KeyError(run_id)
        d = self.runs_dir / run_id
        if not d.is_dir():
            raise KeyError(run_id)
        return d

    def _read_meta(self, run_id: str) -> dict:
        return json.loads((self._dir(run_id) / "meta.json").read_text())

    def _write_meta(self, run_id: str, meta: dict) -> None:
        d = self.runs_dir / run_id
        tmp = d / "meta.json.tmp"
        tmp.write_text(json.dumps(meta, indent=1))
        tmp.replace(d / "meta.json")

    def _mark_orphans(self) -> None:
        """Runs that were active when the backend went down (e.g. a --reload restart).

        If their process is still alive it is adopted: it can still be stopped and is watched by pid
        (see ``adopt_orphans``). Otherwise the run can no longer be tracked and is marked 'lost'.
        """
        for d in self.runs_dir.iterdir():
            meta_file = d / "meta.json"
            if not meta_file.exists():
                continue
            meta = json.loads(meta_file.read_text())
            if meta.get("state") not in ("running", "stopping"):
                continue
            pid = meta.get("pid")
            if pid and self._pid_belongs_to(pid, d):
                self.orphans[d.name] = pid
            else:
                meta.update(state="lost", finished_at=time.time())
                meta_file.write_text(json.dumps(meta, indent=1))

    @staticmethod
    def _pid_belongs_to(pid: int, run_dir: Path) -> bool:
        """True if ``pid`` is alive and is the run started in ``run_dir`` (guards against pid reuse)."""
        try:
            return Path(f"/proc/{pid}/cwd").resolve() == run_dir.resolve()
        except OSError:
            return False

    async def adopt_orphans(self) -> None:
        """Must be called once the event loop runs: watches adopted orphan processes until they exit."""
        for run_id, pid in list(self.orphans.items()):
            self._spawn(self._watch_orphan(run_id, pid))

    async def _watch_orphan(self, run_id: str, pid: int) -> None:
        run_dir = self.runs_dir / run_id
        while self._pid_belongs_to(pid, run_dir):
            await asyncio.sleep(1)
        self.orphans.pop(run_id, None)
        meta = self._read_meta(run_id)
        # not our child any more, so the exit code is unknown
        meta.update(state="stopped" if meta["state"] == "stopping" else "lost", finished_at=time.time())
        self._write_meta(run_id, meta)
        await self._finished(run_id, meta)

    def _spawn(self, coro) -> None:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)  # keep a reference so the task is not garbage collected
        task.add_done_callback(self._tasks.discard)

    def get(self, run_id: str) -> dict:
        return self._read_meta(run_id)

    def set_label(self, run_id: str, label: str | None) -> dict:
        meta = self._read_meta(run_id)
        meta["target_label"] = label
        self._write_meta(run_id, meta)
        return meta

    def list(self) -> list[dict]:
        metas = []
        for d in self.runs_dir.iterdir():
            try:
                metas.append(self._read_meta(d.name))
            except (KeyError, FileNotFoundError, json.JSONDecodeError):
                continue
        return sorted(metas, key=lambda m: m["started_at"], reverse=True)

    # ------------------------------------------------------------------ start / stop
    async def start(self, use_case: str, config_values: dict, schema: dict, connection_id: str | None = None,
                    target_label: str | None = None) -> dict:
        params = {p["name"]: p for p in schema["parameters"]}
        config_values = dict(config_values)  # mutated below (synthetic file fields are popped out)
        args: list[str] = []
        env = os.environ.copy()
        public_config: dict = {}

        run_id = uuid.uuid4().hex[:12]
        run_dir = self.runs_dir / run_id
        run_dir.mkdir()

        try:
            # Use cases that read a file from disk: write that file from the UI fields into the run
            # directory and point the real path parameter at it (see file_params.py).
            file_params.materialize(use_case, config_values, run_dir, args, public_config)

            for key, value in config_values.items():
                p = params.get(key)
                if p is None:
                    raise ValueError(f"Unknown parameter '{key}' for use case {use_case}")
                if value is None or value == "":
                    continue  # unset -> hackingBuddyGPT's own defaults / .env apply
                value = str(value).lower() if isinstance(value, bool) else str(value)
                if p.get("choices") and value not in {c["value"] for c in p["choices"]}:
                    allowed = ", ".join(c["value"] for c in p["choices"])
                    raise ValueError(f"{key} must be one of: {allowed}")
                if p.get("upload"):
                    # an uploaded file: copy it into the run (runs/<id>/files/<param>/) and pass that path;
                    # the config keeps the upload reference so the run can be duplicated
                    try:
                        path = self.uploads.copy_into(value, run_dir / "files" / key,
                                                      directory=p["upload"].get("directory", False))
                    except (ValueError, KeyError) as e:
                        raise ValueError(f"{key} {e}" if isinstance(e, ValueError) else f"{key}: unknown upload")
                    args += [f"--{key}", str(path)]
                    public_config[key] = value
                    continue
                if p["secret"] or any(w in key.lower() for w in SECRET_WORDS):
                    env[key] = value
                    public_config[key] = "<secret>"
                else:
                    args += [f"--{key}", value]
                    public_config[key] = value
        except ValueError:
            shutil.rmtree(run_dir, ignore_errors=True)  # nothing was started: don't leave an empty run
            raise

        meta = {
            "id": run_id,
            "use_case": use_case,
            "config": public_config,
            "connection_id": connection_id,
            "target_label": target_label,
            "state": "running",
            "started_at": time.time(),
            "finished_at": None,
            "exit_code": None,
        }
        self._write_meta(run_id, meta)

        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONPATH"] = str(config.HBGPT_SRC)
        env["PYTHONPYCACHEPREFIX"] = str(config.PYCACHE_PREFIX)
        env["NO_COLOR"] = "1"
        env["COLUMNS"] = "160"

        out = open(run_dir / "output.log", "wb")
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-m", "hackingBuddyGPT.cli.wintermute", use_case, *args,
            cwd=run_dir, env=env, stdout=out, stderr=asyncio.subprocess.STDOUT,
            stdin=asyncio.subprocess.DEVNULL, start_new_session=True,
        )
        out.close()
        self.procs[run_id] = proc
        meta["pid"] = proc.pid
        self._write_meta(run_id, meta)
        self._spawn(self._watch(run_id, proc))
        return meta

    async def _watch(self, run_id: str, proc: asyncio.subprocess.Process) -> None:
        code = await proc.wait()
        meta = self._read_meta(run_id)
        if meta["state"] == "stopping":
            state = "stopped"
        else:
            state = "finished" if code == 0 else "failed"
        meta.update(state=state, exit_code=code, finished_at=time.time())
        self._write_meta(run_id, meta)
        self.procs.pop(run_id, None)
        await self._finished(run_id, meta)

    async def _finished(self, run_id: str, meta: dict) -> None:
        if self.on_finished is not None:
            try:
                await self.on_finished(run_id, meta)
            except Exception:  # a failing hook must not break run bookkeeping
                import traceback
                traceback.print_exc()

    async def stop(self, run_id: str) -> dict:
        """Ctrl+C first so hackingBuddyGPT can shut down cleanly; escalates to SIGTERM/SIGKILL if it
        does not exit in time. Stopping a run that is already 'stopping' kills it immediately."""
        meta = self._read_meta(run_id)
        proc = self.procs.get(run_id)
        pid = proc.pid if proc and proc.returncode is None else self.orphans.get(run_id)
        if pid is None:
            return meta
        if meta["state"] == "running":
            meta["state"] = "stopping"
            self._write_meta(run_id, meta)
            self._signal(pid, signal.SIGINT)  # same as Ctrl+C on the CLI
            self._spawn(self._escalate(run_id, pid))
        elif meta["state"] == "stopping":
            self._signal(pid, signal.SIGKILL)  # user insists
        return meta

    def _exited(self, run_id: str) -> bool:
        proc = self.procs.get(run_id)
        if proc is not None:
            return proc.returncode is not None
        return run_id not in self.orphans or not self._pid_belongs_to(self.orphans[run_id], self.runs_dir / run_id)

    async def _escalate(self, run_id: str, pid: int) -> None:
        # asyncio-based use cases only react to Ctrl+C once the current await (e.g. a long LLM call) returns
        for sig, grace in ((signal.SIGTERM, STOP_GRACE), (signal.SIGKILL, 5)):
            for _ in range(grace * 4):
                if self._exited(run_id):
                    return
                await asyncio.sleep(0.25)
            self._signal(pid, sig)

    @staticmethod
    def _signal(pid: int, sig: int) -> None:
        try:
            os.killpg(pid, sig)  # the run is its own process group (start_new_session=True)
        except ProcessLookupError:
            pass

    # ------------------------------------------------------------------ output
    async def events(self, run_id: str):
        """Yields ('output', text) / ('span', dict) / ('state', meta) until the run is over.

        Works for running and finished runs alike: everything is replayed from the files.
        """
        run_dir = self._dir(run_id)
        out_pos = 0
        log_pos: dict[str, int] = {}
        partial: dict[str, bytes] = {}

        def read_new():
            nonlocal out_pos
            events = []
            out_file = run_dir / "output.log"
            if out_file.exists():
                with open(out_file, "rb") as f:
                    f.seek(out_pos)
                    data = f.read()
                    out_pos += len(data)
                if data:
                    events.append(("output", data.decode("utf-8", "replace")))
            for log in sorted((run_dir / "logs").glob("*.jsonl")):
                with open(log, "rb") as f:
                    f.seek(log_pos.get(log.name, 0))
                    data = partial.pop(log.name, b"") + f.read()
                    log_pos[log.name] = f.tell()
                *lines, rest = data.split(b"\n")
                if rest:
                    partial[log.name] = rest  # incomplete trailing line
                for line in lines:
                    if line.strip():
                        try:
                            events.append(("span", json.loads(line)))
                        except json.JSONDecodeError:
                            pass
            return events

        last_meta = None
        while True:
            meta = self._read_meta(run_id)
            done = meta["state"] not in ("running", "stopping")
            for ev in read_new():  # read *after* checking state so nothing is lost
                yield ev
            if meta != last_meta:
                last_meta = meta
                yield "state", meta
            if done:
                return
            await asyncio.sleep(0.5)

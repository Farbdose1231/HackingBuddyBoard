"""Per-run numbers for the dashboard: outcome, step count, last action and context fill.

Everything is read from the run's JSONL log. Logs only grow, so each file is parsed incrementally
(from the last byte offset seen) and a live run costs only its new lines per poll.
"""
import json
from pathlib import Path

from .report import A_ARGS, A_IN_TOK, A_OP, A_STATE, A_TOOL, DEFAULT_CONTEXT, SUCCESS_STATE, _num

ERROR_STATE = "exception occurred"


class _LogState:
    def __init__(self):
        self.pos: dict[str, int] = {}  # file name -> bytes consumed (complete lines only)
        self.tools: set[str] = set()  # span ids of executed actions
        self.last_action: str | None = None
        self.ctx_last = 0  # input tokens of the latest LLM call = how full the context is now
        self.ctx_peak = 0
        self.outcome: str | None = None
        self.mtime = 0.0

    def feed(self, log: Path) -> None:
        with open(log, "rb") as f:
            f.seek(self.pos.get(log.name, 0))
            data = f.read()
        end = data.rfind(b"\n") + 1  # keep an incomplete last line for the next call
        self.pos[log.name] = self.pos.get(log.name, 0) + end
        for line in data[:end].splitlines():
            try:
                s = json.loads(line)
            except json.JSONDecodeError:
                continue
            a = s.get("attributes") or {}
            if s.get("parent_span_id") is None and A_STATE in a:
                self.outcome = a[A_STATE]
            op = a.get(A_OP)
            if op == "chat":
                tok = int(_num(a.get(A_IN_TOK)))
                if tok:
                    self.ctx_last = tok
                    self.ctx_peak = max(self.ctx_peak, tok)
            elif op == "execute_tool" and s.get("span_id"):
                self.tools.add(s["span_id"])
                self.last_action = _describe(a.get(A_TOOL), a.get(A_ARGS))


def _describe(tool, args) -> str:
    """'sudo -l' for a shell command, otherwise 'tool_name args…'."""
    text = str(args or "")
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict) and isinstance(parsed.get("command"), str):
            return parsed["command"][:200]
    except (json.JSONDecodeError, TypeError):
        pass
    if tool in (None, "", "execute_bash_command"):
        return text[:200]
    return f"{tool} {text}"[:200]


class RunStats:
    def __init__(self, runs_dir: Path):
        self.runs_dir = runs_dir
        self._cache: dict[str, _LogState] = {}

    def summary(self, meta: dict) -> dict:
        run_dir = self.runs_dir / meta["id"]
        st = self._cache.setdefault(meta["id"], _LogState())
        for log in sorted((run_dir / "logs").glob("*.jsonl")):
            try:
                stat = log.stat()
                st.mtime = max(st.mtime, stat.st_mtime)
                if stat.st_size > st.pos.get(log.name, 0):
                    st.feed(log)
            except OSError:
                continue
        try:
            ctx_size = int(_num(meta.get("config", {}).get("llm.context_size"))) or DEFAULT_CONTEXT
        except (TypeError, ValueError):
            ctx_size = DEFAULT_CONTEXT
        return {
            "outcome": st.outcome,
            "result": _result(meta["state"], st.outcome, len(st.tools)),
            "steps": len(st.tools),
            "last_action": st.last_action,
            "last_activity": st.mtime or None,
            "context_size": ctx_size,
            "context_now": st.ctx_last,
            "context_peak": st.ctx_peak,
        }


def _result(state: str, outcome: str | None, steps: int) -> str:
    """root | no_root | error | stopped | live: what the run achieved, for the success chart."""
    if outcome == SUCCESS_STATE:
        return "root"
    if state in ("running", "stopping"):
        return "live"
    if state == "stopped":
        return "stopped"
    if outcome == ERROR_STATE or (state in ("failed", "lost") and not outcome and steps == 0):
        return "error"
    return "no_root"  # gave up: max rounds or another limit, or lost after doing real work

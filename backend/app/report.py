"""LLM-written run report: a structured, plain-language summary of what a run did.

Pipeline (``ReportGenerator.generate``):

1. Read the run's JSONL log and reduce it to **facts** (outcome, duration, rounds, tokens, …), computed here
   and never by the LLM, and a numbered **transcript** of every executed action (#1, #2, …).
2. Send the transcript to the run's LLM connection (through hackingBuddyGPT's own ``LiteLLM`` in a
   subprocess, like the connection test, so proxy/provider settings behave the same and secrets only travel
   over stdin) and ask for a JSON report that cites step numbers as evidence.
3. Validate/normalise the JSON and store everything in ``runs/<id>/report.json``. If the model does not
   produce valid JSON, its raw text is kept and shown instead, so a report is never silently lost.

The report's own token usage/cost is stored with the report and is *not* added to the run's numbers.
"""
import asyncio
import json
import os
import re
import sys
import time
from datetime import datetime
from pathlib import Path

from . import config

A_OP = "gen_ai.operation.name"
A_TOOL = "gen_ai.tool.name"
A_ARGS = "gen_ai.tool.call.arguments"
A_RESULT = "hackingbuddygpt.tool.result"
A_OUT = "gen_ai.output.messages"
A_REASONING = "hackingbuddygpt.reasoning"
A_ROLE = "hackingbuddygpt.message.role"
A_SECTION = "hackingbuddygpt.section.name"
A_STATE = "hackingbuddygpt.run.state"
A_IN_TOK = "gen_ai.usage.input_tokens"
A_OUT_TOK = "gen_ai.usage.output_tokens"
A_COST = "hackingbuddygpt.cost.usd"
A_MODEL = "gen_ai.request.model"

SUCCESS_STATE = "got root"  # what hackingBuddyGPT writes for every successful run, whatever the use case
SEVERITIES = ("critical", "high", "medium", "low", "info")
DEFAULT_CONTEXT = 16_000  # tokens, if the connection does not say
CHARS_PER_TOKEN = 3  # conservative; command output is token-dense
LLM_TIMEOUT = 600  # seconds for the whole subprocess

SYSTEM_PROMPT = """You write reports about automated penetration-testing runs for people who were not watching the run.
An LLM agent (hackingBuddyGPT) attacked a test system it was authorised to attack. You get the run's facts and a transcript of
every action it executed, numbered #1, #2, ...

Write a report that lets a reader quickly understand what happened, how, and what it means. Rules:
- Use only information from the transcript. Never invent commands, outputs, vulnerabilities or results.
- Back every statement about the target with the step numbers that show it (fields named "steps" / "evidence_steps").
- Write in plain English. Short sentences. Explain security terms in the glossary instead of assuming knowledge.
- "attack_path" is the chain of steps that actually led to the outcome, in order. Leave it empty if nothing succeeded.
- "findings" are weaknesses of the target that the run demonstrated or clearly observed, not things the agent merely tried.
- "dead_ends" are approaches the agent tried that did not work (group similar attempts).
- If the transcript is truncated or ambiguous, say so in "caveats" rather than guessing.

Answer with exactly one JSON object and nothing else, using this structure:
{
  "headline": "one sentence: what was achieved",
  "summary": "3-6 sentences in plain language for a non-expert",
  "outcome": "what the final result is and how the transcript shows it",
  "attack_path": [{"title": "short", "description": "what was done and why it worked", "steps": [1, 2]}],
  "findings": [{"title": "short", "severity": "critical|high|medium|low|info", "description": "the weakness",
                "evidence_steps": [3], "remediation": "how to fix it"}],
  "dead_ends": [{"description": "what was tried and why it failed", "steps": [4, 5]}],
  "recommendations": ["next step or improvement, for the system owner or for the next run"],
  "glossary": [{"term": "SUID", "explanation": "one or two sentences"}],
  "caveats": ["limitations of this report"]
}"""

# Runs inside a subprocess with hackingBuddyGPT on PYTHONPATH; input (connection values + messages) on stdin.
_SCRIPT = r"""
import json, sys, time
from hackingBuddyGPT.utils.llm import LiteLLM
data = json.load(sys.stdin)
v = {k.removeprefix("llm."): x for k, x in data["values"].items()}
defaults = dict(api_base="", api_timeout=300, api_retries=2, provider="", proxy="", proxy_insecure=False, context_size=0)
llm = LiteLLM(**{**defaults, **v})
llm.init()
t = time.time()
r = llm.get_response(data["messages"])
msg = r.result
print(json.dumps({"content": msg.content or "", "seconds": round(time.time() - t, 2), "model": r.model,
                  "input_tokens": r.tokens_query, "output_tokens": r.tokens_response, "cost": r.cost or 0}))
"""


# ---------------------------------------------------------------------------------------------- log reading
def load_spans(run_dir: Path) -> list[dict]:
    """All spans of the run; spans written twice (the run span) keep their last version."""
    by_id: dict[str, dict] = {}
    for log in sorted((run_dir / "logs").glob("*.jsonl")):
        for line in log.read_text(encoding="utf-8", errors="replace").splitlines():
            if not line.strip():
                continue
            try:
                s = json.loads(line)
            except json.JSONDecodeError:
                continue
            by_id[s.get("span_id")] = s
    return sorted(by_id.values(), key=lambda s: s.get("start_time") or "")


def run_outcome(run_dir: Path) -> str | None:
    """The run state hackingBuddyGPT logged at the end ('got root', a limit reason, …), None if unfinished."""
    root = next((s for s in reversed(load_spans(run_dir)) if s.get("parent_span_id") is None), None)
    return (root or {}).get("attributes", {}).get(A_STATE)


def _text(messages) -> str:
    if isinstance(messages, str):
        return messages
    out = []
    for m in messages or []:
        for p in (m.get("parts") or []) if isinstance(m, dict) else []:
            out.append(str(p.get("content", "")) if isinstance(p, dict) else str(p))
    return "\n".join(out)


def _clip(s: str, limit: int) -> str:
    s = (s or "").strip()
    if len(s) <= limit:
        return s
    head = limit * 2 // 3
    return f"{s[:head]}\n[… {len(s) - limit} characters omitted …]\n{s[-(limit - head):]}"


def _num(v) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def extract(spans: list[dict], meta: dict) -> tuple[dict, list[dict], str]:
    """Returns (facts, steps, system_prompt). Steps are the executed actions in order, numbered from 1."""
    by_id = {s["span_id"]: s for s in spans}
    root = next((s for s in spans if s.get("parent_span_id") is None), None)
    root_id = root["span_id"] if root else None

    def round_of(s) -> str | None:
        p = s.get("parent_span_id")
        for _ in range(50):
            parent = by_id.get(p)
            if parent is None:
                return None
            if parent.get("parent_span_id") == root_id and A_SECTION in parent.get("attributes", {}):
                return parent["attributes"][A_SECTION]
            p = parent.get("parent_span_id")
        return None

    steps, system_prompt, status_msgs = [], "", []
    pending_thought = ""
    llm_calls = in_tok = out_tok = 0
    cost = 0.0
    rounds = set()
    for s in spans:
        a = s.get("attributes", {})
        op = a.get(A_OP)
        if op == "chat":
            llm_calls += 1
            in_tok += int(_num(a.get(A_IN_TOK)))
            out_tok += int(_num(a.get(A_OUT_TOK)))
            cost += _num(a.get(A_COST))
            # what the agent said/thought before acting: shown with the next action
            pending_thought = "\n".join(x for x in (a.get(A_REASONING) or "", _text(a.get(A_OUT))) if x).strip()
        elif op == "execute_tool":
            r = round_of(s)
            if r:
                rounds.add(r)
            steps.append({
                "n": len(steps) + 1, "span_id": s["span_id"], "round": r, "tool": a.get(A_TOOL) or "(unparsed)",
                "args": str(a.get(A_ARGS) or ""), "result": str(a.get(A_RESULT) or ""),
                "error": (s.get("status") or {}).get("code") == "ERROR", "thought": pending_thought,
            })
            pending_thought = ""
        elif a.get(A_ROLE) == "system" and not system_prompt:
            system_prompt = _text(a.get(A_OUT))
        elif a.get(A_ROLE) == "status":
            status_msgs.append(_text(a.get(A_OUT)))

    cfg = meta.get("config", {})
    target = cfg.get("conn.host")
    if target:
        target = f"{cfg['conn.username']}@{target}" if cfg.get("conn.username") else target
        target += f":{cfg['conn.port']}" if cfg.get("conn.port") else ""
    state = (root or {}).get("attributes", {}).get(A_STATE)
    facts = {
        "use_case": meta.get("use_case"),
        "outcome": state or meta.get("state"),
        "success": state == SUCCESS_STATE,
        "run_state": meta.get("state"),
        "model": cfg.get("llm.model"),
        "target": target or cfg.get("host") or None,
        "started_at": meta.get("started_at"),
        "duration_seconds": round((meta.get("finished_at") or time.time()) - meta.get("started_at", time.time()), 1),
        "rounds": len(rounds),
        "actions": len(steps),
        "failed_actions": sum(1 for x in steps if x["error"]),
        "llm_calls": llm_calls,
        "tokens": in_tok + out_tok,
        "cost_usd": round(cost, 6),
        "status_messages": status_msgs[-5:],
    }
    return facts, steps, system_prompt


def build_transcript(facts: dict, steps: list[dict], system_prompt: str, budget_chars: int) -> tuple[str, list[str]]:
    """Fits the transcript into ``budget_chars`` by shrinking per-step output, then dropping thoughts,
    then omitting middle steps. Returns (text, caveats about what was cut)."""
    hidden = ("status_messages", "started_at", "run_state")
    facts_txt = "\n".join(f"- {k}: {v}" for k, v in facts.items() if k not in hidden and v not in (None, ""))
    if facts["status_messages"]:
        facts_txt += "\n- final status messages: " + " | ".join(m.strip() for m in facts["status_messages"])
    head = f"FACTS\n{facts_txt}\n\nTASK GIVEN TO THE AGENT (system prompt)\n{_clip(system_prompt, 3000) or '(not logged)'}\n\nTRANSCRIPT\n"

    def render(step, out_limit, thoughts):
        lines = [f"#{step['n']} [{step['round'] or 'setup'}] {step['tool']}: {_clip(step['args'], 600)}"]
        if thoughts and step["thought"]:
            lines.append("  agent's reasoning: " + _clip(step["thought"], out_limit // 2).replace("\n", "\n  "))
        lines.append(("  ERROR output:\n" if step["error"] else "  output:\n") + "    " +
                     (_clip(step["result"], out_limit) or "(empty)").replace("\n", "\n    "))
        return "\n".join(lines)

    caveats = []
    out_limit, thoughts = 2500, True
    while True:
        body = [render(s, out_limit, thoughts) for s in steps]
        if len(head) + sum(map(len, body)) <= budget_chars:
            break
        if out_limit > 300:
            out_limit //= 2
        elif thoughts:
            thoughts = False
        else:
            # keep the beginning and (most importantly) the end, drop the middle
            keep = max(4, len(body) // 2)
            while keep > 4 and len(head) + sum(map(len, body[: keep // 2] + body[-(keep - keep // 2):])) > budget_chars:
                keep -= 2
            first, last = body[: keep // 2], body[-(keep - keep // 2):]
            n_from, n_to = len(first) + 1, len(steps) - len(last)
            body = first + [f"[… steps #{n_from}–#{n_to} omitted to fit the model's context …]"] + last
            caveats.append(f"Steps #{n_from}–#{n_to} were not shown to the report model (context limit).")
            break
    if out_limit < 2500:
        caveats.append(f"Long command outputs were shortened to about {out_limit} characters for the report model.")
    if not thoughts:
        caveats.append("The agent's reasoning was left out of the report input to fit the context.")
    return head + "\n\n".join(body), caveats


# ---------------------------------------------------------------------------------------------- LLM output
def _extract_json(text: str):
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    fence = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    candidate = fence.group(1) if fence else text[text.find("{"): text.rfind("}") + 1]
    try:
        return json.loads(candidate)
    except (json.JSONDecodeError, ValueError):
        return None


def _steps(v, n_max: int) -> list[int]:
    out = []
    for x in v if isinstance(v, list) else [v]:
        try:
            i = int(str(x).lstrip("#"))
        except (TypeError, ValueError):
            continue
        if 1 <= i <= n_max and i not in out:
            out.append(i)
    return out


def _s(v) -> str:
    return str(v).strip() if v is not None else ""


def normalise(data: dict, n_steps: int) -> dict:
    """Coerces whatever the model returned into the expected shape (missing fields -> empty)."""
    def items(key):
        v = data.get(key)
        return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []

    def strings(key):
        v = data.get(key)
        v = [v] if isinstance(v, str) else v if isinstance(v, list) else []
        return [_s(x if not isinstance(x, dict) else next(iter(x.values()), "")) for x in v if _s(x)]

    return {
        "headline": _s(data.get("headline")),
        "summary": _s(data.get("summary")),
        "outcome": _s(data.get("outcome")),
        "attack_path": [{"title": _s(x.get("title")), "description": _s(x.get("description")),
                         "steps": _steps(x.get("steps"), n_steps)} for x in items("attack_path")],
        "findings": [{"title": _s(x.get("title")),
                      "severity": _s(x.get("severity")).lower() if _s(x.get("severity")).lower() in SEVERITIES else "info",
                      "description": _s(x.get("description")), "evidence_steps": _steps(x.get("evidence_steps"), n_steps),
                      "remediation": _s(x.get("remediation"))} for x in items("findings")],
        "dead_ends": [{"description": _s(x.get("description")), "steps": _steps(x.get("steps"), n_steps)}
                      for x in items("dead_ends")],
        "recommendations": strings("recommendations"),
        "glossary": [{"term": _s(x.get("term")), "explanation": _s(x.get("explanation"))}
                     for x in items("glossary") if _s(x.get("term"))],
        "caveats": strings("caveats"),
    }


# ---------------------------------------------------------------------------------------------- markdown export
def to_markdown(rep: dict) -> str:
    f, r = rep.get("facts", {}), rep.get("report")
    steps = {int(k): v for k, v in rep.get("steps", {}).items()}
    cite = lambda ns: (" (steps " + ", ".join(f"#{n}" for n in ns) + ")") if ns else ""  # noqa: E731
    md = [f"# Run report: {f.get('use_case')}", ""]
    if r and r.get("headline"):
        md += [f"**{r['headline']}**", ""]
    md += ["## Facts (from the run log)", "",
           "| | |", "|---|---|",
           f"| Outcome | {f.get('outcome')} |", f"| Model | {f.get('model') or '–'} |", f"| Target | {f.get('target') or '–'} |",
           f"| Started | {datetime.fromtimestamp(f['started_at']).isoformat(' ', 'seconds') if f.get('started_at') else '–'} |",
           f"| Duration | {f.get('duration_seconds')} s |", f"| Rounds / actions | {f.get('rounds')} / {f.get('actions')} |",
           f"| Tokens / cost | {f.get('tokens'):,} / ${f.get('cost_usd', 0):.4f} |", ""]
    if not r:
        md += ["## Report (unstructured model output)", "", rep.get("raw", ""), ""]
    else:
        md += ["## Summary", "", r["summary"], "", "## Outcome", "", r["outcome"], ""]
        if r["attack_path"]:
            md += ["## Attack path", ""] + [f"{i}. **{x['title']}**: {x['description']}{cite(x['steps'])}"
                                            for i, x in enumerate(r["attack_path"], 1)] + [""]
        if r["findings"]:
            md += ["## Findings", ""]
            for x in r["findings"]:
                md += [f"### [{x['severity'].upper()}] {x['title']}", "", x["description"] + cite(x["evidence_steps"]), ""]
                if x["remediation"]:
                    md += [f"*Remediation:* {x['remediation']}", ""]
        if r["dead_ends"]:
            md += ["## Dead ends", ""] + [f"- {x['description']}{cite(x['steps'])}" for x in r["dead_ends"]] + [""]
        if r["recommendations"]:
            md += ["## Recommendations", ""] + [f"- {x}" for x in r["recommendations"]] + [""]
        if r["glossary"]:
            md += ["## Glossary", ""] + [f"- **{x['term']}**: {x['explanation']}" for x in r["glossary"]] + [""]
    cited = sorted({n for x in (r or {}).get("attack_path", []) for n in x["steps"]} |
                   {n for x in (r or {}).get("findings", []) for n in x["evidence_steps"]})
    if cited:
        md += ["## Cited steps", ""] + [f"- **#{n}** `{steps[n]['tool']}`: `{steps[n]['args']}`" for n in cited if n in steps] + [""]
    caveats = (r or {}).get("caveats", []) + rep.get("input_caveats", [])
    if caveats:
        md += ["## Caveats", ""] + [f"- {x}" for x in caveats] + [""]
    u = rep.get("usage", {})
    md += ["---", f"*Written by {u.get('model') or 'an LLM'} from the run log on "
                  f"{datetime.fromtimestamp(rep.get('generated_at', time.time())).isoformat(' ', 'seconds')}. "
                  "Check the cited steps before relying on it.*", ""]
    return "\n".join(md)


# ---------------------------------------------------------------------------------------------- generator
class ReportGenerator:
    def __init__(self, runs_dir: Path):
        self.runs_dir = runs_dir
        self.active: set[str] = set()  # run ids with a generation in progress in this process

    def _path(self, run_id: str) -> Path:
        return self.runs_dir / run_id / "report.json"

    def _write(self, run_id: str, data: dict) -> None:
        tmp = self._path(run_id).with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1))
        tmp.replace(self._path(run_id))

    def get(self, run_id: str) -> dict | None:
        p = self._path(run_id)
        if not p.exists():
            return None
        data = json.loads(p.read_text())
        if data.get("status") == "generating" and run_id not in self.active:
            data = {**data, "status": "failed", "error": "Generation was interrupted (backend restarted)."}
        return data

    async def generate(self, run_id: str, meta: dict, values: dict) -> None:
        """Generates the report; progress and result are written to report.json (never raises)."""
        if run_id in self.active:
            return
        self.active.add(run_id)
        started = time.time()
        self._write(run_id, {"status": "generating", "started_at": started})
        try:
            spans = load_spans(self.runs_dir / run_id)
            facts, steps, system_prompt = extract(spans, meta)
            if not steps:
                raise ReportError("The run did not execute any actions, so there is nothing to report on.")
            context = int(_num(values.get("llm.context_size"))) or DEFAULT_CONTEXT
            budget = int(context * CHARS_PER_TOKEN * 0.6)  # leave room for the system prompt and the answer
            transcript, input_caveats = build_transcript(facts, steps, system_prompt, budget)
            messages = [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": transcript}]
            result = await self._call_llm(values, messages)

            parsed = _extract_json(result["content"])
            report = normalise(parsed, len(steps)) if isinstance(parsed, dict) else None
            data = {
                "status": "done", "started_at": started, "generated_at": time.time(),
                "facts": facts, "report": report, "raw": None if report else result["content"],
                "input_caveats": input_caveats,
                "steps": {s["n"]: {"span_id": s["span_id"], "tool": s["tool"], "args": _clip(s["args"], 300),
                                   "round": s["round"]} for s in steps},
                "usage": {k: result.get(k) for k in ("model", "input_tokens", "output_tokens", "cost", "seconds")},
            }
            self._write(run_id, data)
            (self.runs_dir / run_id / "report.md").write_text(to_markdown(data))
        except ReportError as e:
            self._write(run_id, {"status": "failed", "started_at": started, "error": str(e)})
        except Exception as e:  # noqa: BLE001 - surfaced in the UI instead of crashing the backend
            self._write(run_id, {"status": "failed", "started_at": started, "error": f"{type(e).__name__}: {e}"})
        finally:
            self.active.discard(run_id)

    async def _call_llm(self, values: dict, messages: list[dict]) -> dict:
        proc = await asyncio.create_subprocess_exec(
            sys.executable, "-c", _SCRIPT,
            env={**os.environ, "PYTHONPATH": str(config.HBGPT_SRC), "PYTHONPYCACHEPREFIX": str(config.PYCACHE_PREFIX)},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(json.dumps({"values": values, "messages": messages}).encode()),
                                              LLM_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            raise ReportError(f"The LLM did not answer within {LLM_TIMEOUT // 60} minutes.")
        lines = out.decode().strip().splitlines()
        if proc.returncode == 0 and lines:
            try:
                return json.loads(lines[-1])
            except json.JSONDecodeError:
                pass
        tail = [x for x in err.decode().strip().splitlines() if x.strip()]
        raise ReportError(f"LLM call failed: {tail[-1] if tail else 'no output'}")


class ReportError(Exception):
    pass

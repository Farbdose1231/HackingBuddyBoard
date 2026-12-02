# hackingBuddyGPT Web UI

React frontend + FastAPI backend that starts hackingBuddyGPT runs and shows their results live.
The `hackingBuddyGPT/` folder is never modified: the backend puts `hackingBuddyGPT/src` on
`PYTHONPATH` and starts each run as `python -m hackingBuddyGPT.cli.wintermute <UseCase> --opt value …`
in its own directory `backend/runs/<id>/`.

- Use cases and their parameters are discovered automatically from hackingBuddyGPT; the form is generated from them.
- Capability catalogue: `backend/catalogue.yaml` holds the human-written maturity level (stable / WIP / pre-alpha),
  description, requirements and limitations of each use case. It is re-read on change, no restart needed.
- Run reports: when a run ends successfully, the run's LLM connection writes a structured report (summary, attack path,
  findings, dead ends, recommendations, glossary) from the run log into `runs/<id>/report.json` and `report.md`. Hard
  numbers (outcome, duration, tokens, …) are taken from the log, not from the LLM; every statement cites step numbers.
  Other finished runs can get a report by hand (Report tab). Disable the automatic report with `AUTO_REPORT` in `app/main.py`.
- Secrets (API keys, passwords) go to the subprocess via environment variables, not the command line or disk.
- Live results: the backend tails the run's JSONL log (`runs/<id>/logs/*.jsonl`) and console output and
  streams them to the browser via Server-Sent Events. Finished runs are replayed from the same files.

## Run
Development (hot reload, Node runs in a podman container): `./dev.sh` → http://localhost:5173
Production-like: `./build.sh`, then `cd backend && .venv/bin/uvicorn app.main:app --port 8000` → http://localhost:8000

First-time backend setup: `cd backend && UV_PROJECT_ENVIRONMENT=.venv uv sync`

## API
`GET /api/use-cases` · `GET /api/catalogue` · `POST /api/runs {use_case, config}` · `GET /api/runs` · `GET /api/runs/{id}` ·
`POST /api/runs/{id}/stop` · `GET|POST /api/runs/{id}/report` · `GET /api/runs/{id}/report.md` · `GET /api/runs/{id}/events` (SSE: `output`, `span`, `state`)

No authentication: bind to localhost only. The backend launches processes that attack the configured target.

#!/usr/bin/env bash
# Starts backend (http://localhost:8000) and the Vite dev server in a podman container (http://localhost:5173).
set -e
cd "$(dirname "$0")"
(cd backend && UV_PROJECT_ENVIRONMENT=.venv uv sync -q)
(cd backend && PYTHONDONTWRITEBYTECODE=1 .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app) &
BACK=$!
trap 'kill $BACK 2>/dev/null' EXIT
# Wait for the backend before starting the frontend; abort loudly if it dies (e.g. port 8000 already in use).
until curl -sf -m 2 -o /dev/null http://127.0.0.1:8000/api/use-cases; do
  kill -0 $BACK 2>/dev/null || { echo "dev.sh: backend failed to start (see error above)" >&2; exit 1; }
  sleep 0.5
done
podman run --rm -it --network host -v "$PWD/frontend":/app:Z -w /app -e API_URL=http://localhost:8000 \
  docker.io/library/node:22-alpine sh -c "npm install --no-audit --no-fund && npm run dev"

#!/usr/bin/env bash
# Builds the frontend (in a container) into frontend/dist; the backend then serves it on http://localhost:8000.
set -e
cd "$(dirname "$0")"
podman run --rm -v "$PWD/frontend":/app:Z -w /app docker.io/library/node:22-alpine \
  sh -c "npm install --no-audit --no-fund && npm run build"
echo "Now run: cd backend && .venv/bin/uvicorn app.main:app --port 8000"

"""Checks an LLM connection without spending tokens where possible.

1. Ask the provider's *models* endpoint (``GET <api_base>/v1/models``; OpenRouter: ``/auth/key``, since its model
   list is public). That verifies endpoint, API key and, if listed, the model name, at zero token cost.
2. Only if the provider has no usable models endpoint (404/405/non-JSON), fall back to one real request
   with ``max_tokens=1`` through hackingBuddyGPT's own LiteLLM configuration (~10 tokens).

Secrets are handled in memory (fallback: JSON on stdin of a subprocess), never on a command line.
"""
import asyncio
import json
import os
import sys
import time
from urllib.parse import urlparse

import httpx

from . import config

DEFAULT_API_BASE = "https://openrouter.ai/api"  # same default as hackingBuddyGPT's LiteLLM


def _model_candidates(model: str) -> set[str]:
    """litellm names are '<provider>/<model>'; providers list just '<model>' (OpenRouter keeps 'vendor/model')."""
    out = {model}
    if "/" in model:
        out.add(model.split("/", 1)[1])
        if model.startswith("openrouter/"):
            out.add(model.removeprefix("openrouter/"))
    return out


async def test_connection(values: dict, timeout: float = 15) -> dict:
    base = (values.get("llm.api_base") or DEFAULT_API_BASE).rstrip("/")
    if urlparse(base).scheme not in ("http", "https"):
        return {"ok": False, "error": f"'{base}' is not a valid http(s) URL"}
    key = values.get("llm.api_key") or ""
    model = str(values.get("llm.model") or "")
    proxy = values.get("llm.proxy") or None
    verify = not values.get("llm.proxy_insecure", False)

    is_openrouter = urlparse(base).hostname == "openrouter.ai"
    api_root = base if base.endswith("/v1") else base + "/v1"
    url = api_root + ("/auth/key" if is_openrouter else "/models")
    headers = {"Authorization": f"Bearer {key}", "x-api-key": key, "anthropic-version": "2023-06-01"}

    start = time.time()
    try:
        async with httpx.AsyncClient(timeout=timeout, proxy=proxy, verify=verify, follow_redirects=True) as client:
            r = await client.get(url, headers=headers)
    except httpx.TimeoutException:
        return {"ok": False, "error": f"No response from {base} within {timeout:.0f}s"}
    except httpx.HTTPError as e:
        return {"ok": False, "error": f"Cannot reach {base}: {e or type(e).__name__}"}
    seconds = round(time.time() - start, 2)

    if r.status_code in (401, 403):
        return {"ok": False, "error": f"{url} rejected the API key (HTTP {r.status_code})"}
    try:
        body = r.json()
    except ValueError:
        body = None
    if r.status_code != 200 or not isinstance(body, dict):
        return await _one_token_call(values, f"{url} gave HTTP {r.status_code} (no models endpoint)")

    result = {"ok": True, "method": "models endpoint", "tokens": 0, "seconds": seconds, "url": url}
    if is_openrouter:
        return result | {"detail": "API key accepted (model name is not verified; OpenRouter has no cheap per-key check)"}
    ids = {m.get("id") for m in body.get("data", []) if isinstance(m, dict)}
    if ids and not (_model_candidates(model) & ids):
        return result | {"warning": f"Key accepted, but model '{model}' is not in the provider's model list ({len(ids)} models)"}
    return result | {"detail": f"API key accepted{', model found' if ids else ''}"}


_SCRIPT = r"""
import json, sys, time
import litellm
from hackingBuddyGPT.utils.llm import LiteLLM
v = {k.removeprefix("llm."): x for k, x in json.load(sys.stdin).items()}
llm = LiteLLM(**{**dict(api_base="", api_timeout=30, api_retries=0, provider="", proxy="", proxy_insecure=False, context_size=0), **v})
llm.init()
t = time.time()
r = litellm.completion(model=llm.model, messages=[{"role": "user", "content": "hi"}], max_tokens=1,
                       api_key=llm.api_key, timeout=30, num_retries=0,
                       extra_body={"provider": {"only": [llm.provider]}} if llm.provider else None)
print(json.dumps({"seconds": round(time.time() - t, 2), "tokens": r.usage.total_tokens}))
"""


async def _one_token_call(values: dict, why: str) -> dict:
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-c", _SCRIPT,
        env={**os.environ, "PYTHONPATH": str(config.HBGPT_SRC), "PYTHONPYCACHEPREFIX": str(config.PYCACHE_PREFIX)},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(json.dumps(values).encode()), 60)
    except asyncio.TimeoutError:
        proc.kill()
        return {"ok": False, "error": "No response to the 1-token test request within 60s"}
    lines = out.decode().strip().splitlines()
    if proc.returncode == 0 and lines:
        try:
            return {"ok": True, "method": "1-token request", "detail": f"Fallback because {why}", **json.loads(lines[-1])}
        except json.JSONDecodeError:
            pass
    tail = [l for l in err.decode().strip().splitlines() if l.strip()]
    return {"ok": False, "error": tail[-1] if tail else "Test failed"}

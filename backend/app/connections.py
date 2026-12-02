"""Saved LLM connections: a named set of llm.* parameters that can be picked for a run.

Stored in connections.json (mode 0600) since the API key has to be reusable. The API never returns
secret values, only whether one is set.
"""
import json
import os
import uuid
from pathlib import Path

LLM_PREFIX = "llm."


class ConnectionStore:
    def __init__(self, path: Path):
        self.path = path

    def _load(self) -> dict[str, dict]:
        if not self.path.exists():
            return {}
        return json.loads(self.path.read_text())

    def _save(self, data: dict[str, dict]) -> None:
        tmp = self.path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(data, f, indent=1)
        tmp.replace(self.path)

    @staticmethod
    def _public(c: dict, secret_keys: set[str]) -> dict:
        values = {k: v for k, v in c["values"].items() if k not in secret_keys}
        return {"id": c["id"], "name": c["name"], "values": values,
                "secrets_set": sorted(k for k in c["values"] if k in secret_keys)}

    def list(self, secret_keys: set[str]) -> list[dict]:
        return [self._public(c, secret_keys) for c in sorted(self._load().values(), key=lambda c: c["name"].lower())]

    def get(self, cid: str) -> dict:
        return self._load()[cid]

    def upsert(self, cid: str | None, name: str, values: dict, secret_keys: set[str]) -> dict:
        data = self._load()
        for k in values:
            if not k.startswith(LLM_PREFIX):
                raise ValueError(f"Connections only hold llm.* parameters, got '{k}'")
        values = {k: v for k, v in values.items() if v not in (None, "")}
        if cid:
            old = data[cid]  # KeyError -> 404
            # an empty secret field on edit means "keep the stored one"
            for k in secret_keys:
                if k not in values and k in old["values"]:
                    values[k] = old["values"][k]
        else:
            cid = uuid.uuid4().hex[:12]
        data[cid] = {"id": cid, "name": name.strip(), "values": values}
        self._save(data)
        return self._public(data[cid], secret_keys)

    def delete(self, cid: str) -> None:
        data = self._load()
        del data[cid]
        self._save(data)

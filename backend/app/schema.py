"""Discovers the use cases of hackingBuddyGPT and their configurable parameters.

This runs inside the backend process, which has hackingBuddyGPT on its PYTHONPATH (see config.py).
"""
from typing import Any

from hackingBuddyGPT.usecases.usecase import use_cases
from hackingBuddyGPT.utils.configurable import (
    ChoiceParameterDefinition,
    Parseable,
    dfs_flatmap,
    no_default,
)


def _type_name(t: Any) -> str:
    return getattr(t, "__name__", str(t))


def _describe(name: list[str], p: Any) -> dict | None:
    # "$" entries are meta nodes (complex / choice parameters), not user-settable values
    if name[-1] == "$" or isinstance(p, ChoiceParameterDefinition) or p.type not in (str, int, float, bool):
        return None
    if name == ["log", "log_dir"]:
        return None  # the backend controls where logs go (one directory per run)
    default = None if isinstance(p.default, no_default) else p.default
    return {
        "name": ".".join(name),
        "type": _type_name(p.type),
        "default": default,
        "required": isinstance(p.default, no_default),
        "description": p.description or "",
        "secret": bool(p.secret) or any(w in ".".join(name).lower() for w in ("password", "passwd", "api_key", "token", "secret")),
    }


def build_schema() -> list[dict]:
    result = []
    for name, uc in sorted(use_cases.items()):
        try:
            parseable = Parseable(uc, description=uc.description)
            params = dfs_flatmap(parseable._parameter_collection, _describe)
        except Exception as e:  # a broken use case must not take down the whole listing
            result.append({"name": name, "description": uc.description, "parameters": [], "error": str(e)})
            continue
        result.append({"name": name, "description": uc.description, "parameters": params})
    return result


if __name__ == "__main__":
    import json

    print(json.dumps(build_schema(), indent=1))

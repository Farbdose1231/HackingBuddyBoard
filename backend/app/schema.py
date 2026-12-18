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


# Parameters that hackingBuddyGPT declares as free strings but that only accept a fixed set of values.
# The UI shows these as a dropdown (value, label); runs.py rejects anything else. An unset value
# ("") still means "use hackingBuddyGPT's default"; an entry with value "" relabels that default option.
CHOICES: dict[tuple[str, str], list[tuple[str, str]]] = {
    # strategy_from_string() knows only these; anything else silently falls back to icl
    ("WebAPITesting", "strategy_string"): [
        ("", "Default · icl"),
        ("cot", "cot · chain of thought"),
        ("tot", "tot · tree of thought"),
        ("icl", "icl · in-context learning"),
    ],
    # web_api_testing.VALID_MODES; "test" needs --surface
    ("WebAPITesting", "mode"): [
        ("auto", "auto · detect the surface, then pentest it"),
        ("document", "document · detect and write the spec only"),
        ("test", "test · pentest the given surface (needs surface)"),
    ],
}


# Parameters that take a path on the backend machine. The UI shows a file upload instead of a text field;
# runs.py copies the upload into the run directory and passes its path (see uploads.py).
#   accept    – file picker filter (HTML accept attribute), "" for any file
#   directory – the parameter wants a folder: several files may be uploaded and the folder is passed
#   hint      – shown in the empty upload box
#   description (optional) – replaces hackingBuddyGPT's description, which talks about a path
UPLOADS: dict[tuple[str, str], dict] = {
    # load_surface() decides OpenAPI vs sitemap by extension and content, so the file name is kept
    ("WebAPITesting", "surface"): {
        "accept": ".json,.yaml,.yml,.xml,.txt,.html,.htm", "directory": False,
        "hint": "OpenAPI spec (.json / .yaml) or sitemap (.xml, URL list, HTML page)",
        "description": "The API surface to pentest. When given, detection is skipped. Required for mode \"test\".",
    },
    # RagBackground loads **/*.md from the folder
    ("PrivEscLinux", "rag_path"): {
        "accept": ".md", "directory": True,
        "hint": "Markdown documents used as background knowledge",
        "description": "Documents the agent retrieves background knowledge from (RAG). Several files can be chosen.",
    },
}
# any SSH connection's key file, whatever the use case
UPLOAD_SUFFIXES: dict[str, dict] = {
    "keyfilename": {"accept": "", "directory": False, "hint": "SSH private key (e.g. id_ed25519)",
                    "description": "Private key for the SSH login. Optional; without it the password is used."},
}


def upload_spec(use_case: str, name: str) -> dict | None:
    spec = UPLOADS.get((use_case, name))
    if spec is None:
        spec = next((s for suffix, s in UPLOAD_SUFFIXES.items() if name.split(".")[-1] == suffix), None)
    return spec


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
            for p in params:
                choices = CHOICES.get((name, p["name"]))
                if choices:
                    p["choices"] = [{"value": v, "label": label} for v, label in choices]
                upload = upload_spec(name, p["name"])
                if upload:
                    upload = dict(upload)
                    p["description"] = upload.pop("description", None) or p["description"]
                    p["upload"] = upload
        except Exception as e:  # a broken use case must not take down the whole listing
            result.append({"name": name, "description": uc.description, "parameters": [], "error": str(e)})
            continue
        result.append({"name": name, "description": uc.description, "parameters": params})
    return result


if __name__ == "__main__":
    import json

    print(json.dumps(build_schema(), indent=1))

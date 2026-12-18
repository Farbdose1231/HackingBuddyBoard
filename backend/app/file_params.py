"""Configure-in-the-UI for use cases that otherwise read a file from disk.

A few hackingBuddyGPT use cases take their target and settings from a file whose path is passed on
the command line (``WebAPITesting`` reads a JSON config, ``AD`` reads a scenario markdown file). The
Web UI should not make the user prepare such a file by hand and point at it: instead it shows the
file's *contents* as ordinary form fields, and at launch the backend writes the file into the run
directory and points the real path parameter at it.

Each entry below describes, per use case:

* ``param``   – the real hackingBuddyGPT parameter that must point at the generated file. It is
                removed from the parameter list the UI sees (so it is no longer a path to fill in).
* ``filename``– the file written into the run directory (``runs/<id>/``).
* ``fields``  – synthetic parameters shown in the UI instead, in the same shape as the discovered
                parameters (name, type, required, secret, description, and an extra ``multiline``
                flag for textarea fields). Their names must not collide with the use case's real
                parameters.
* ``build``   – turns the entered field values (``{name: value}``) into the file's text.

A file is only written when at least one field was filled in; otherwise the parameter is left unset
and hackingBuddyGPT falls back to its own default (e.g. AD's built-in scenario template).
"""
import json


def _field(name, *, type="str", required=False, secret=False, multiline=False, description="", default=None):
    return {"name": name, "type": type, "required": required, "secret": secret,
            "multiline": multiline, "description": description, "default": default, "synthetic": True}


def _lines(text):
    return [line.strip() for line in str(text or "").splitlines() if line.strip()]


def _build_web_api_config(v):
    cfg = {
        "name": "target",
        "host": str(v.get("host", "")).strip(),
        "description": str(v.get("description", "")).strip(),
        "correct_endpoints": _lines(v.get("correct_endpoints")),
        "query_params": {},
        # PenTestingInformation reads these unconditionally (os.path.join(..., None) crashes);
        # "" means "no file", as in hackingBuddyGPT's tests/test_files/test_config.json
        "password_file": "",
        "csv_file": "",
    }
    token = str(v.get("token", "")).strip()
    if token:
        cfg["token"] = token
    return json.dumps(cfg, indent=2) + "\n"


def _build_scenario(v):
    return str(v.get("scenario", "")).rstrip() + "\n"


FILE_PARAMS = {
    "WebAPITesting": {
        "param": "config_path",
        "filename": "api_config.json",
        "build": _build_web_api_config,
        "fields": [
            _field("host", required=True,
                   description="Base URL of the API under test, e.g. https://api.example.com. "
                               "Detection and testing run against this host."),
            _field("token", secret=True,
                   description="Bearer token / API key sent with requests, if the API needs auth. Optional."),
            _field("description", multiline=True,
                   description="One or two sentences describing what the API does. Helps the agent. Optional."),
            _field("correct_endpoints", multiline=True,
                   description="Known endpoints, one per line (e.g. /users or /users/{id}). Optional; used only "
                               "to score how well discovery did, never to drive the attack."),
        ],
    },
    "AD": {
        "param": "scenario_path",
        "filename": "scenario.md",
        "build": _build_scenario,
        "fields": [
            _field("scenario", multiline=True,
                   description="Scenario / system prompt: the objective, target scope and rules of engagement. "
                               "Leave empty to use hackingBuddyGPT's built-in template."),
        ],
    },
}


def augment_schema(schema: list[dict]) -> list[dict]:
    """Replace each file-path parameter with the synthetic fields the UI collects for it."""
    for uc in schema:
        spec = FILE_PARAMS.get(uc["name"])
        if not spec:
            continue
        uc["parameters"] = [p for p in uc["parameters"] if p["name"] != spec["param"]]
        uc["parameters"] += spec["fields"]
    return schema


def materialize(use_case: str, config_values: dict, run_dir, args: list[str], public_config: dict) -> None:
    """Pull synthetic field values out of ``config_values``, write the file, and wire ``--<param>``.

    Mutates ``config_values`` (removing the synthetic keys so the normal arg loop ignores them),
    ``args`` and ``public_config``. Raises ``ValueError`` if a required field is missing.
    """
    spec = FILE_PARAMS.get(use_case)
    if not spec:
        return

    values = {f["name"]: config_values.pop(f["name"]) for f in spec["fields"] if f["name"] in config_values}

    def _set(name):
        v = values.get(name)
        return v is not None and str(v).strip() != ""

    missing = [f["name"] for f in spec["fields"] if f.get("required") and not _set(f["name"])]
    if missing:
        raise ValueError(f"{', '.join(missing)} {'is' if len(missing) == 1 else 'are'} required")

    if not any(_set(f["name"]) for f in spec["fields"]):
        return  # nothing entered: leave the parameter unset, hackingBuddyGPT uses its own default

    path = run_dir / spec["filename"]
    path.write_text(spec["build"](values))
    args += [f"--{spec['param']}", str(path)]

    # record the entered values (not the generated path) so the run can be reviewed and duplicated
    for f in spec["fields"]:
        if _set(f["name"]):
            public_config[f["name"]] = "<secret>" if f.get("secret") else values[f["name"]]

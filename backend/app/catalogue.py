"""Capability catalogue: human-written metadata (maturity, description, requirements) per use case.

The text lives in ``catalogue.yaml`` so it can be edited freely; the file is re-read whenever it changes,
so edits show up without restarting the backend. A broken or incomplete file never breaks the UI: every
use case discovered from hackingBuddyGPT gets an entry (``unclassified`` if the file does not describe
it), and everything that looks wrong is returned in ``problems`` for the Capabilities page to show.
"""
from pathlib import Path

import yaml

UNCLASSIFIED = "unclassified"
_UNCLASSIFIED_LEVEL = {
    "label": "Unclassified",
    "tone": "muted",
    "order": 99,
    "description": "This use case exists in hackingBuddyGPT but is not described in catalogue.yaml yet.",
}
_TONES = {"ok", "warn", "bad", "muted"}


def _text(v) -> str:
    return str(v).strip() if v is not None else ""


def _str_list(v) -> list[str]:
    if v is None:
        return []
    if isinstance(v, str):
        return [v.strip()]
    return [_text(x) for x in v if _text(x)]


class Catalogue:
    def __init__(self, path: Path):
        self.path = path
        self._cache: tuple[float, dict] | None = None

    def _load(self) -> tuple[dict, list[str]]:
        try:
            mtime = self.path.stat().st_mtime
        except FileNotFoundError:
            return {}, [f"{self.path.name} not found; all use cases are shown as unclassified."]
        if self._cache and self._cache[0] == mtime:
            return self._cache[1], []
        try:
            data = yaml.safe_load(self.path.read_text()) or {}
            if not isinstance(data, dict):
                raise ValueError("top level must be a mapping")
        except (yaml.YAMLError, ValueError) as e:
            # not cached: the next request tries again (the user is probably still editing)
            return {}, [f"{self.path.name} could not be read, all use cases are shown as unclassified: {e}"]
        self._cache = (mtime, data)
        return data, []

    def build(self, use_cases: dict[str, list[str]]) -> dict:
        """``use_cases`` maps every discovered use case to the names of its parameters."""
        data, problems = self._load()

        levels = {}
        for key, lv in (data.get("levels") or {}).items():
            lv = lv or {}
            tone = lv.get("tone", "muted")
            if tone not in _TONES:
                problems.append(f"Level '{key}': unknown tone '{tone}' (use one of {', '.join(sorted(_TONES))}).")
                tone = "muted"
            levels[str(key)] = {
                "label": _text(lv.get("label")) or str(key),
                "tone": tone,
                "order": lv.get("order", 50),
                "description": _text(lv.get("description")),
            }
        levels[UNCLASSIFIED] = _UNCLASSIFIED_LEVEL

        domains = {str(k): _text(v) or str(k) for k, v in (data.get("domains") or {}).items()}

        described = data.get("use_cases") or {}
        entries = {}
        for name, param_names in use_cases.items():
            raw = described.get(name) or {}
            maturity = str(raw.get("maturity", UNCLASSIFIED))
            if maturity not in levels:
                problems.append(f"{name}: unknown maturity '{maturity}' (defined levels: {', '.join(k for k in levels if k != UNCLASSIFIED)}).")
                maturity = UNCLASSIFIED
            domain = raw.get("domain")
            if domain is not None and str(domain) not in domains:
                problems.append(f"{name}: unknown domain '{domain}'; add it under 'domains'.")
                domains[str(domain)] = str(domain)
            entries[name] = {
                "title": _text(raw.get("title")) or name,
                "domain": str(domain) if domain is not None else None,
                "maturity": maturity,
                "summary": _text(raw.get("summary")),
                "details": _text(raw.get("details")),
                "requires": _str_list(raw.get("requires")),
                "limitations": _str_list(raw.get("limitations")),
                "show": [p for p in _str_list(raw.get("show")) if p in param_names],
            }
            for p in _str_list(raw.get("show")):
                if p not in param_names:
                    problems.append(f"{name}: 'show' lists '{p}', but the use case has no such parameter.")
            if name not in described:
                problems.append(f"{name} is not described in {self.path.name}.")

        for name in described:
            if name not in entries:
                problems.append(f"{self.path.name} describes '{name}', but hackingBuddyGPT has no such use case.")

        return {"levels": levels, "domains": domains, "use_cases": entries, "problems": problems,
                "file": str(self.path)}

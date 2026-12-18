"""File uploads for parameters that hackingBuddyGPT reads from a path on disk.

Some parameters (an SSH private key, the OpenAPI spec / sitemap of ``WebAPITesting``, the RAG
document folder of ``PrivEscLinux``) take a *path* on the machine running the backend. Instead of
making the user put a file there and type its path, the UI uploads the file and the parameter's value
becomes an upload reference ``"<id>:<label>"`` (the id locates the upload, the label is only for
display, e.g. ``"3f2a…:openapi.yaml"`` or ``"3f2a…:4 files"``). At launch, ``runs.py`` copies the
upload into the run directory and passes that copy's path to hackingBuddyGPT, so every run keeps
exactly the file it ran with, and duplicating a run reuses the same upload.

Uploads are stored in ``backend/uploads/<id>/``, one file per upload or several for a folder upload.
"""
import os
import re
import shutil
import uuid
from pathlib import Path

MAX_FILE_SIZE = 20 * 1024 * 1024
MAX_FILES = 200
_ID = re.compile(r"^[0-9a-f]{12}$")
_REF = re.compile(r"^([0-9a-f]{12}):(.*)$", re.S)


def safe_name(name: str) -> str:
    """The file's base name with anything unusual replaced; keeps the extension (load_surface needs it)."""
    base = os.path.basename(str(name or "").replace("\\", "/")).strip()
    base = re.sub(r"[^A-Za-z0-9._ -]", "_", base).strip(" .")
    return base[:120] or "file"


class UploadStore:
    def __init__(self, root: Path):
        self.root = root

    def _dir(self, upload_id: str) -> Path:
        if not _ID.match(upload_id or ""):
            raise KeyError(upload_id)
        return self.root / upload_id

    def add(self, upload_id: str | None, name: str, data: bytes) -> dict:
        """Store one file, in a new upload (``upload_id`` None) or added to an existing one."""
        if len(data) > MAX_FILE_SIZE:
            raise ValueError(f"File is larger than {MAX_FILE_SIZE // (1024 * 1024)} MiB")
        if upload_id is None:
            upload_id = uuid.uuid4().hex[:12]
            d = self._dir(upload_id)
            d.mkdir(parents=True, mode=0o700)
        else:
            d = self._dir(upload_id)
            if not d.is_dir():
                raise KeyError(upload_id)
            if sum(1 for _ in d.iterdir()) >= MAX_FILES:
                raise ValueError(f"An upload holds at most {MAX_FILES} files")
        target = d / safe_name(name)
        stem, suffix, n = target.stem, target.suffix, 1
        while target.exists():  # same name twice in a folder upload: keep both
            n += 1
            target = d / f"{stem}-{n}{suffix}"
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)  # may be a private key
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        return {"id": upload_id, "files": sorted(p.name for p in d.iterdir())}

    def resolve(self, value: str) -> Path:
        """The upload directory a ``"<id>:<label>"`` reference points at."""
        m = _REF.match(str(value or ""))
        if not m:
            raise ValueError("is not an uploaded file (upload the file again)")
        d = self._dir(m.group(1))
        if not d.is_dir() or not any(d.iterdir()):
            raise ValueError("refers to an upload that no longer exists (upload the file again)")
        return d

    def copy_into(self, value: str, dest: Path, *, directory: bool) -> Path:
        """Copy the referenced upload to ``dest`` (a folder) and return the path to pass on.

        For a file parameter that is the single uploaded file, for a folder parameter the folder.
        """
        src = self.resolve(value)
        files = sorted(p for p in src.iterdir() if p.is_file())
        if not directory and len(files) != 1:
            raise ValueError("expects a single file")
        dest.mkdir(parents=True, exist_ok=True, mode=0o700)
        for f in files:
            shutil.copy2(f, dest / f.name)
            os.chmod(dest / f.name, 0o600)
        return dest if directory else dest / files[0].name

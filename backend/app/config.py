import os
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
PROJECT_DIR = BACKEND_DIR.parent.parent
# hackingBuddyGPT is deliberately not installed; its src folder is put on PYTHONPATH instead,
# so nothing inside the hackingBuddyGPT folder is ever modified.
HBGPT_SRC = Path(os.environ.get("HBGPT_SRC", PROJECT_DIR / "hackingBuddyGPT" / "src"))
RUNS_DIR = Path(os.environ.get("RUNS_DIR", BACKEND_DIR / "runs"))
UPLOADS_DIR = Path(os.environ.get("UPLOADS_DIR", BACKEND_DIR / "uploads"))  # files uploaded for path parameters
FRONTEND_DIST = BACKEND_DIR.parent / "frontend" / "dist"

# Never write __pycache__ next to hackingBuddyGPT's sources.
PYCACHE_PREFIX = BACKEND_DIR / ".pycache"

os.environ["PYTHONPATH"] = os.pathsep.join(filter(None, [str(HBGPT_SRC), os.environ.get("PYTHONPATH")]))
os.environ["PYTHONPYCACHEPREFIX"] = str(PYCACHE_PREFIX)
import sys  # noqa: E402

sys.path.insert(0, str(HBGPT_SRC))
sys.pycache_prefix = str(PYCACHE_PREFIX)

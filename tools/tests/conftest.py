import os
from pathlib import Path

# Tool tests use the synthetic test organization, never a deployment's organization.json.
os.environ["TT_ORGANIZATION_FILE"] = str(Path(__file__).resolve().parents[2] / "backend" / "tests" / "organization.json")

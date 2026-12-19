"""Compatibility for deployment names during the neutral-name transition."""

import os
from pathlib import Path

LEGACY_PREFIX = "KSHER_AGENT_DATA_MCP_"
LEGACY_SERVICE_NAME = "ksher-agent-data-mcp"
SERVICE_NAME = "agent-data-mcp"


def compatible_env(name: str) -> str | None:
    legacy_name = LEGACY_PREFIX + name.removeprefix("DATA_MCP_")
    current = os.environ.get(name)
    legacy = os.environ.get(legacy_name)
    if current is not None and legacy is not None and current != legacy:
        raise RuntimeError(f"Conflicting Data MCP settings: {name} and its legacy alias")
    return current if current is not None else legacy


def compatible_home_path(area: str, *parts: str) -> Path:
    parent = Path.home() / area
    canonical = parent / SERVICE_NAME
    legacy = parent / LEGACY_SERVICE_NAME
    root = legacy if legacy.exists() and not canonical.exists() else canonical
    return root.joinpath(*parts)

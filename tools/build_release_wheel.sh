#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${ROOT_DIR}/release/wheels"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

PYTHON_BIN="${PYTHON:-}"
if [[ -z "${PYTHON_BIN}" ]]; then
  if [[ -x "${ROOT_DIR}/.venv/bin/python" ]]; then
    PYTHON_BIN="${ROOT_DIR}/.venv/bin/python"
  else
    PYTHON_BIN="python3"
  fi
fi

VERSION="$(
  cd "${ROOT_DIR}"
  "${PYTHON_BIN}" - <<'PY'
import tomllib
from pathlib import Path

with Path("pyproject.toml").open("rb") as f:
    print(tomllib.load(f)["project"]["version"])
PY
)"

mkdir -p "${OUT_DIR}"
rm -f "${OUT_DIR}"/agent_data_mcp-*.whl "${OUT_DIR}"/ksher_agent_data_mcp-*.whl

(
  cd "${ROOT_DIR}"
  "${PYTHON_BIN}" -m pip wheel --no-deps --wheel-dir "${TMP_DIR}" .
)

# Build an old-name dependency wheel without shipping a second copy of the service.
mkdir -p "${TMP_DIR}/legacy"
"${PYTHON_BIN}" - "${ROOT_DIR}/pyproject.toml" "${TMP_DIR}/legacy/pyproject.toml" <<'PYMETA'
import json
from pathlib import Path
import sys
import tomllib

project = tomllib.loads(Path(sys.argv[1]).read_text())["project"]
version = project["version"]
name = project["name"]
metadata = [
    '[build-system]',
    'requires = ["hatchling>=1.25"]',
    'build-backend = "hatchling.build"',
    '[project]',
    'name = "ksher-agent-data-mcp"',
    f'version = {json.dumps(version)}',
    f'requires-python = {json.dumps(project["requires-python"])}',
    f'dependencies = [{json.dumps(name + "==" + version)}]',
    '[project.optional-dependencies]',
]
for extra in project.get("optional-dependencies", {}):
    metadata.append(f'{extra} = [{json.dumps(name + "[" + extra + "]==" + version)}]')
metadata.extend(['[tool.hatch.build.targets.wheel]', 'bypass-selection = true'])
Path(sys.argv[2]).write_text("\n".join(metadata) + "\n")
PYMETA
"${PYTHON_BIN}" -m pip wheel --no-deps --wheel-dir "${TMP_DIR}" "${TMP_DIR}/legacy"

WHEEL="${TMP_DIR}/agent_data_mcp-${VERSION}-py3-none-any.whl"
if [[ ! -f "${WHEEL}" ]]; then
  echo "Expected wheel not found: ${WHEEL}" >&2
  exit 1
fi

cp "${WHEEL}" "${TMP_DIR}/ksher_agent_data_mcp-${VERSION}-py3-none-any.whl" "${OUT_DIR}/"
printf '%s\n' "agent_data_mcp-${VERSION}-py3-none-any.whl" > "${OUT_DIR}/latest.txt"
shasum -a 256 "${OUT_DIR}/agent_data_mcp-${VERSION}-py3-none-any.whl" "${OUT_DIR}/ksher_agent_data_mcp-${VERSION}-py3-none-any.whl"

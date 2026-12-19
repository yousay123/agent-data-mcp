#!/usr/bin/env python3
"""Fail when public source or reachable Git history contains private material."""

from __future__ import annotations

import argparse
import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SKIP_DIRS = {".git", ".venv", "node_modules", "dist", "build", "target", ".pytest_cache"}
MAX_FILE_BYTES = 10 * 1024 * 1024

RULES = {
    "private IPv4 address": re.compile(
        rb"(?<!\d)(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|"
        rb"172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?!\d)"
    ),
    "private key": re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
    "AWS access key": re.compile(rb"AKIA[0-9A-Z]{16}"),
    "GitHub token": re.compile(rb"gh" + rb"[pousr]_[A-Za-z0-9]{30,}"),
    "Slack token": re.compile(rb"xo" + rb"[xbaprs]-[A-Za-z0-9-]{10,}"),
    "credential-like env assignment": re.compile(
        rb"(?im)^\s*(?:password|passwd|secret|token|app_secret)\s*=\s*"
        rb"(?!\s*(?:$|<[^>]+>|example|test|dummy))[A-Za-z0-9_+/=-]{8,}\s*$"
    ),
    "credential-like structured value": re.compile(
        rb"(?im)['\"](?:password|passwd|secret|token|app_secret)['\"]\s*:\s*['\"]"
        rb"(?!<[^>]+>|example|test|dummy)[^'\"\r\n]{8,}['\"]"
    ),
    "bundled business vocabulary": re.compile(rb"mer" + rb"chant", re.IGNORECASE),
    "company domain": re.compile(rb"ks" + rb"herpay[.]com", re.IGNORECASE),
    "company email": re.compile(rb"@ks" + rb"her[.]com", re.IGNORECASE),
    "private Feishu document": re.compile(rb"(?:feishu[.]cn|larksuite[.]com)/(?:docx|wiki)/"),
    "local user path": re.compile(rb"/(?:Users|home)/barry(?:/|$)"),
    "internal schema": re.compile(rb"ks" + rb"her_" + rb"bi_dense", re.IGNORECASE),
    "internal credential table": re.compile(rb"dim_agent_" + rb"ck_user_info", re.IGNORECASE),
    "internal metadata table": re.compile(rb"s_indicator_" + rb"dict_detail_info", re.IGNORECASE),
}


# Only these compatibility tokens may carry the former namespace. Restrict the
# exception to migration entry points and their documentation/tests, never to
# arbitrary source files or full lines.
_BRAND = b"ks" + b"her"
_LEGACY_PACKAGE = _BRAND + b"_agent_data_mcp"
_LEGACY_COMMANDS = (_BRAND + b"-agent-data-mcp", _BRAND + b"-agent-data-api", _BRAND + b"-agent-data-amber-api")
_LEGACY_ENV_PREFIX = _BRAND.upper() + b"_AGENT_DATA_MCP_"
_LEGACY_ENV_KEYS = tuple(_LEGACY_ENV_PREFIX + key for key in (b"ENV_FILE", b"RUNTIME_HOME", b"ENABLE_STANDALONE_STDIO"))
_LEGACY_JAVA = b"com." + _BRAND + b".agentdatamcp"
_LEGACY_JAVA_PREFIX = _BRAND + b".data-mcp."
_LEGACY_NPM = b"@" + _BRAND + b"/plugin-data-mcp"
_LEGACY_PATH_PREFIX = "src/" + _LEGACY_PACKAGE.decode() + "/"
_LEGACY_LAUNCHER = "bin/" + _LEGACY_COMMANDS[0].decode()
_LEGACY_JAVA_LAUNCHER = "java-gateway/src/main/java/" + _LEGACY_JAVA.decode().replace(".", "/") + "/GatewayApplication.java"

COMPATIBILITY_TOKENS = {
    "pyproject.toml": (_LEGACY_PACKAGE, *_LEGACY_COMMANDS),
    "src/agent_data_mcp/compat_config.py": (_LEGACY_ENV_PREFIX, _LEGACY_COMMANDS[0]),
    "botmux-plugin-data-mcp/src/compat-config.js": (_LEGACY_ENV_PREFIX, *_LEGACY_COMMANDS),
    "botmux-plugin-data-mcp/scripts/pack-compat.mjs": (_LEGACY_NPM,),
    "tools/build_release_wheel.sh": (_LEGACY_PACKAGE, *_LEGACY_COMMANDS),
    "docs/legacy-client-entry-migration.md": (_LEGACY_COMMANDS[0],),
    "docs/naming-compatibility.md": (_LEGACY_PACKAGE, *_LEGACY_COMMANDS, *_LEGACY_ENV_KEYS, _LEGACY_JAVA, _LEGACY_JAVA_PREFIX, _LEGACY_NPM),
    _LEGACY_JAVA_LAUNCHER: (_LEGACY_JAVA,),
    "java-gateway/src/main/java/org/datamcp/gateway/client/DataMcpClientConfig.java": (_LEGACY_JAVA_PREFIX,),
    "java-gateway/src/test/java/org/datamcp/gateway/client/DataMcpCompatibilityTest.java": (_LEGACY_JAVA_PREFIX,),
    "tests/test_naming_compatibility.py": (_LEGACY_PACKAGE, *_LEGACY_ENV_KEYS, *_LEGACY_COMMANDS),
    "botmux-plugin-data-mcp/scripts/test-naming-compatibility.mjs": (*_LEGACY_ENV_KEYS, *_LEGACY_COMMANDS),
}

# The previous import tree may contain only these exact forwarding modules.
# This prevents the namespace exception from becoming a general source tree.
_LEGACY_PYTHON_MODULES = frozenset({
    "access_audit", "amber_api", "amber_auth", "api", "audit.logger", "config",
    "credentials.base", "credentials.memory", "credentials.tchouse_d",
    "datasources.dlc", "datasources.registry", "db.permission_metadata",
    "db.query_executor", "db.sql_guard", "db.sql_parser", "db.validation_message",
    "dependencies", "export", "identity", "metadata.catalog", "metadata.snapshot",
    "models.contracts", "query_plan", "result_context", "server", "source_version",
    "tools.service",
})
_LEGACY_PYTHON_ENTRY_POINTS = frozenset({"amber_api", "api", "server"})


def _is_legacy_python_forwarder(relative: str, payload: bytes) -> bool:
    name = relative.removeprefix(_LEGACY_PATH_PREFIX)
    payload = payload.replace(b"\r\n", b"\n")
    if name == "__init__.py":
        return payload == (
            b'"""Compatibility imports for the previous package name."""\n'
            b'from agent_data_mcp import __all__, __version__\n'
        )
    if name == "datasources/__init__.py":
        return payload == (
            b'"""Compatibility exports for the former datasource package."""\n'
            b'from agent_data_mcp.datasources import DataSourceAdapter, DataSourceRegistry\n\n'
            b'__all__ = ["DataSourceAdapter", "DataSourceRegistry"]\n'
        )
    if not name.endswith(".py"):
        return False
    module = name[:-3].replace("/", ".")
    if module not in _LEGACY_PYTHON_MODULES or name != module.replace(".", "/") + ".py":
        return False
    target = f"agent_data_mcp.{module}"
    header = (
        f'"""Compatibility alias for {target}."""\n'
        'from importlib import import_module\nimport sys\n\n'
    )
    if module in _LEGACY_PYTHON_ENTRY_POINTS:
        body = (
            'if __name__ == "__main__":\n'
            f'    import_module("{target}").main()\nelse:\n'
            f'    sys.modules[__name__] = import_module("{target}")\n'
        )
    else:
        body = f'sys.modules[__name__] = import_module("{target}")\n'
    return payload == (header + body).encode()


def _brand_findings(path: str, payload: bytes) -> bool:
    # Historical labels carry the object id followed by the path.
    relative = path.split(":", 1)[-1]
    if relative.startswith(_LEGACY_PATH_PREFIX):
        return not _is_legacy_python_forwarder(relative, payload)
    if _BRAND in relative.lower().encode() and not (
        relative in {_LEGACY_LAUNCHER, _LEGACY_JAVA_LAUNCHER}
        or re.fullmatch(r"release/wheels/" + re.escape(_LEGACY_PACKAGE.decode()) + r"-[0-9A-Za-z.]+-py3-none-any\.whl", relative)
    ):
        return True
    scrubbed = payload
    for token in COMPATIBILITY_TOKENS.get(relative, ()):
        scrubbed = scrubbed.replace(token, b"")
    return _BRAND in scrubbed.lower()


def _scan(label: str, payload: bytes) -> list[str]:
    # A filename can itself disclose a private namespace even when its payload
    # is binary. Large/binary bytes remain subject to separate release inspection.
    relative = label.split(":", 1)[-1].encode()
    if len(payload) > MAX_FILE_BYTES or b"\x00" in payload[:8192]:
        payload = b""
    findings = [
        f"{label}: {name}" for name, pattern in RULES.items()
        if pattern.search(payload) or name == "bundled business vocabulary" and pattern.search(relative)
    ]
    if _brand_findings(label, payload):
        findings.append(f"{label}: former brand outside compatibility aliases")
    return findings


def scan_worktree() -> list[str]:
    findings: list[str] = []
    for path in ROOT.rglob("*"):
        relative = path.relative_to(ROOT)
        if not path.is_file() or any(part in SKIP_DIRS for part in relative.parts):
            continue
        # Local interpreter caches are not source. Reachable Git blobs are
        # still scanned independently, including any accidentally tracked cache.
        if "__pycache__" in relative.parts and path.suffix == ".pyc":
            continue
        findings.extend(_scan(relative.as_posix(), path.read_bytes()))
    return findings


def scan_history(base: str | None = None) -> list[str]:
    findings: list[str] = []
    # GitHub supplies an all-zero previous revision for the first branch push.
    # Its entire reachable history must be scanned.
    revision = f"{base}..HEAD" if base and base != "0" * 40 else "HEAD"
    objects = subprocess.run(
        ["git", "rev-list", "--objects", revision],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.splitlines()
    for line in objects:
        object_id, _, path = line.partition(" ")
        if not path:
            continue
        object_type = subprocess.run(
            ["git", "cat-file", "-t", object_id],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        if object_type != "blob":
            continue
        payload = subprocess.run(
            ["git", "cat-file", "blob", object_id],
            cwd=ROOT,
            check=True,
            capture_output=True,
        ).stdout
        findings.extend(_scan(f"{object_id[:12]}:{path}", payload))
    return findings


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--history", action="store_true", help="also scan every reachable Git blob")
    parser.add_argument(
        "--history-base",
        help="only scan Git objects introduced after this revision (for example a PR base SHA)",
    )
    args = parser.parse_args()
    findings = scan_worktree()
    if args.history:
        findings.extend(scan_history(args.history_base))
    if findings:
        print("Public-source safety scan failed:")
        for finding in sorted(set(findings)):
            print(f"- {finding}")
        return 1
    print("Public-source safety scan passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

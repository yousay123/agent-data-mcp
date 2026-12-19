import importlib
from pathlib import Path

import pytest

from agent_data_mcp.compat_config import compatible_env, compatible_home_path
from agent_data_mcp.config import get_settings


def test_legacy_imports_reuse_canonical_modules():
    for module in ("config", "datasources.dlc", "metadata.catalog", "tools.service"):
        assert importlib.import_module("ksher_agent_data_mcp." + module) is importlib.import_module(
            "agent_data_mcp." + module
        )


def test_legacy_host_file_is_accepted_and_conflict_is_rejected(tmp_path, monkeypatch):
    private_file = tmp_path / "private-env"
    private_file.write_text("QUERY_TIMEOUT_SECONDS='17'\n")
    monkeypatch.delenv("DATA_MCP_ENV_FILE", raising=False)
    monkeypatch.setenv("KSHER_AGENT_DATA_MCP_ENV_FILE", str(private_file))
    get_settings.cache_clear()
    try:
        assert get_settings().query_timeout_seconds == 17
        monkeypatch.setenv("DATA_MCP_ENV_FILE", str(private_file))
        assert compatible_env("DATA_MCP_ENV_FILE") == str(private_file)
        monkeypatch.setenv("DATA_MCP_ENV_FILE", str(tmp_path / "other"))
        get_settings.cache_clear()
        with pytest.raises(RuntimeError, match="Conflicting Data MCP"):
            get_settings()
    finally:
        get_settings.cache_clear()


def test_old_home_paths_work_until_neutral_root_exists(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    old = tmp_path / ".cache" / "ksher-agent-data-mcp"
    old.mkdir(parents=True)
    assert compatible_home_path(".cache", "run", "api.sock") == old / "run" / "api.sock"
    new = tmp_path / ".cache" / "agent-data-mcp"
    new.mkdir()
    assert compatible_home_path(".cache", "run", "api.sock") == new / "run" / "api.sock"


def test_public_scan_only_exempts_compatibility_tokens():
    from runpy import run_path
    scan = run_path(str(Path(__file__).resolve().parents[1] / "tools" / "check_public_repo.py"))["_scan"]
    old_name = b"ks" + b"her-agent-data-mcp"
    assert scan("unrelated.txt", old_name)
    assert scan("src/agent_data_mcp/compat_config.py", old_name) == []
    assert scan("src/agent_data_mcp/compat_config.py", old_name + b" " + b"ks" + b"her other")
    assert scan("unrelated-" + (b"ks" + b"her").decode() + ".png", b"\x00")
    assert scan("sample-" + (b"mer" + b"chant").decode() + ".json", b"{}")
    legacy_root = Path("src") / "ksher_agent_data_mcp"
    repo_root = Path(__file__).resolve().parents[1]
    for path in (repo_root / legacy_root).rglob("*.py"):
        alias = path.relative_to(repo_root).as_posix()
        assert scan(alias, path.read_bytes()) == []
        assert scan(alias, path.read_bytes() + b"\nsynthetic_extension = True\n")
    legitimate = (repo_root / legacy_root / "config.py").read_bytes()
    assert scan((legacy_root / "extra.py").as_posix(), legitimate)
    assert scan((legacy_root / "config.py").as_posix(), legitimate.replace(b"agent_data_mcp.config", b"agent_data_mcp.identity"))
    assert scan((legacy_root / "config.py").as_posix(), b"\x00")


def test_amber_extension_is_opt_in_and_legacy_imports_are_lazy():
    import subprocess
    import sys

    source = Path(__file__).resolve().parents[1] / "src"
    code = '''
import sys
import agent_data_mcp.api
assert 'agent_data_mcp.extensions.amber.api' not in sys.modules
assert 'agent_data_mcp.extensions.amber.auth' not in sys.modules
from agent_data_mcp.extensions.amber import api, auth
import agent_data_mcp.amber_api as compat_api
import ksher_agent_data_mcp.amber_auth as legacy_auth
assert api is compat_api
assert auth is legacy_auth
assert not api.get_settings().amber_enabled
'''
    subprocess.run([sys.executable, "-c", code], cwd=source, check=True)


def test_legacy_stdio_launcher_keeps_opt_in_gate_and_protocol():
    import os
    import subprocess
    import sys

    import anyio
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client

    root = Path(__file__).resolve().parents[1]
    config = {
        "PYTHONPATH": str(root / "src"),
        "MCP_ENV": "dev",
        "CREDENTIAL_PROVIDER": "memory",
        "METADATA_PROVIDER": "memory",
        "QUERY_EXECUTOR": "dry_run",
    }
    env = {**os.environ, **config}
    for key in ("DATA_MCP_ENABLE_STANDALONE_STDIO", "KSHER_AGENT_DATA_MCP_ENABLE_STANDALONE_STDIO"):
        env.pop(key, None)
    args = ["-m", "ksher_agent_data_mcp.server"]
    refused = subprocess.run([sys.executable, *args], env=env, input="", text=True, capture_output=True, timeout=5)
    assert refused.returncode != 0
    assert "Refusing to start standalone Python Data MCP stdio server" in refused.stderr

    async def list_legacy_tools():
        options = StdioServerParameters(
            command=sys.executable, args=args, cwd=str(root),
            env={**config, "KSHER_AGENT_DATA_MCP_ENABLE_STANDALONE_STDIO": "1"},
        )
        async with stdio_client(options) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                tools = await session.list_tools()
                assert "validate_sql_for_user" in {tool.name for tool in tools.tools}

    anyio.run(list_legacy_tools)

import json
from io import BytesIO
from urllib.parse import parse_qs, urlparse

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.db import query_executor
from agent_data_mcp.db.query_executor import TChouseCQueryExecutor
from agent_data_mcp.models.contracts import CredentialRef, Status


def credential():
    return CredentialRef(
        user_union_id="on_synthetic", tchouse_account="synthetic",
        jdbc_url="jdbc:clickhouse://example.invalid:8123/default;user=synthetic;password=synthetic",
        password_secret_ref="memory://synthetic", datasource="tchouse-c",
    )


@pytest.mark.parametrize("configured,explicit,expected", [(0, None, None), (9, None, "9"), (0, 4, "4"), (9, 0, None)])
def test_cluster_row_settings_are_not_overridden_at_zero(monkeypatch, configured, explicit, expected):
    observed = {}

    def open_response(request, timeout):
        observed.update(parse_qs(urlparse(request.full_url).query))
        return BytesIO(b'{"data": [], "rows": 0}')

    monkeypatch.setattr(query_executor, "urlopen", open_response)
    result = TChouseCQueryExecutor(Settings(MAX_ROWS=configured)).run(credential(), "SELECT 1", 10, max_rows=explicit)
    assert result.status == Status.SUCCESS
    assert observed["result_overflow_mode"] == ["throw"]
    if expected is None:
        assert "max_result_rows" not in observed
    else:
        assert observed["max_result_rows"] == [expected]
        assert observed["result_overflow_mode"] == ["throw"]
    assert "max_result_bytes" not in observed
    assert "max_memory_usage" not in observed


@pytest.mark.parametrize("delta,success", [(-1, False), (0, True), (1, True)])
def test_response_capacity_checked_before_json_parsing(monkeypatch, delta, success):
    body = json.dumps({"data": [{"value": "中" * 10}], "rows": 1}, ensure_ascii=False).encode()
    reads = []
    response = BytesIO(body)
    original_read = response.read

    def read(size=-1):
        reads.append(size)
        return original_read(size)

    response.read = read
    monkeypatch.setattr(query_executor, "urlopen", lambda request, timeout: response)
    settings = Settings(DATA_MCP_QUERY_MAX_RESPONSE_BYTES=len(body) + delta)
    result = TChouseCQueryExecutor(settings).run(credential(), "SELECT value FROM fixture", 10)
    assert response.closed
    assert reads == [len(body) + delta + 1]
    assert (result.status == Status.SUCCESS) == success
    if success:
        assert result.rows == [{"value": "中" * 10}]
    else:
        assert result.error_code == "query_result_byte_limit_exceeded"
        assert result.rows == []
        assert result.row_count == 0
        assert result.retryable is False


def test_oversized_invalid_body_is_never_parsed_and_slot_is_released(monkeypatch):
    responses = [BytesIO(b"not-json" * 20), BytesIO(b'{"data": [], "rows": 0}')]
    monkeypatch.setattr(query_executor, "urlopen", lambda request, timeout: responses.pop(0))
    executor = TChouseCQueryExecutor(Settings(DATA_MCP_QUERY_MAX_RESPONSE_BYTES=32, QUERY_MAX_CONCURRENCY=1))
    failed = executor.run(credential(), "SELECT 1", 10)
    assert failed.error_code == "query_result_byte_limit_exceeded"
    assert executor.run(credential(), "SELECT 1", 10).status == Status.SUCCESS

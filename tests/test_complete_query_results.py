import time

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.datasources.dlc import DlcQueryExecutor
from agent_data_mcp.db import query_executor
from agent_data_mcp.db.query_executor import TChouseCQueryExecutor
from agent_data_mcp.db.sql_guard import SqlGuard
from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog
from agent_data_mcp.models.contracts import CredentialRef, Status, UserContext


@pytest.mark.parametrize("ceiling", [0, 1000, 50000])
@pytest.mark.parametrize("sql", [
    "SELECT dt FROM demo.events_daily",
    "SELECT dt FROM demo.events_daily LIMIT 60000",
    "SELECT * FROM (SELECT dt FROM demo.events_daily LIMIT 10) LIMIT 60000",
    "SELECT dt FROM demo.events_daily UNION ALL SELECT dt FROM demo.events_daily",
])
def test_normal_queries_preserve_limit_semantics(ceiling, sql):
    guard = SqlGuard(Settings(MAX_ROWS=ceiling, REQUIRE_PARTITION_FILTER=False), MemoryMetadataCatalog())
    result = guard.validate(UserContext(union_id="on_synthetic"), sql)
    assert result.status == Status.SUCCESS
    assert result.normalized_sql == sql
    assert not any(issue.code in {"limit_injected", "limit_capped"} for issue in result.issues)


@pytest.mark.parametrize("ceiling,expected_status", [(0, Status.SUCCESS), (50000, Status.SUCCESS), (1000, Status.ERROR)])
def test_clickhouse_returns_all_rows_or_no_rows(monkeypatch, ceiling, expected_status):
    rows = [{"value": value} for value in range(1200)]
    observed = {}

    def execute(**kwargs):
        observed.update(kwargs)
        return {"meta": [{"name": "value", "type": "UInt64"}], "data": rows, "rows": len(rows)}

    monkeypatch.setattr(query_executor, "execute_clickhouse_json", execute)
    credential = CredentialRef(user_union_id="on_synthetic", tchouse_account="synthetic",
        jdbc_url="jdbc:clickhouse://example.invalid:8123/default;user=synthetic;password=synthetic",
        password_secret_ref="memory://synthetic", datasource="tchouse-c")
    result = TChouseCQueryExecutor(Settings(MAX_ROWS=ceiling)).run(credential, "SELECT value FROM fixture", 10)
    assert result.status == expected_status
    assert result.rows == (rows if expected_status == Status.SUCCESS else [])
    if ceiling:
        assert observed["query_settings"]["result_overflow_mode"] == "throw"
        assert observed["query_settings"]["max_result_rows"] == str(ceiling)
    else:
        assert observed["query_settings"]["result_overflow_mode"] == "throw"
        assert "max_result_rows" not in observed["query_settings"]


class PagedResults:
    def __init__(self, fail_second=False):
        self.pages = []
        self.fail_second = fail_second

    def call(self, action, payload, timeout):
        assert action == "DescribeTaskResult"
        self.pages.append(payload)
        if payload["NextToken"]:
            if self.fail_second:
                raise RuntimeError("synthetic transport failure")
            return {"TaskInfo": {"ResultSet": [[value] for value in range(1000, 1201)], "NextToken": ""}}
        return {"TaskInfo": {"ResultSchema": [{"Name": "value", "Type": "bigint"}],
            "ResultSet": [[value] for value in range(1000)], "NextToken": "page_two"}}


@pytest.mark.parametrize("ceiling,expected_status", [(0, Status.SUCCESS), (50000, Status.SUCCESS), (1000, Status.ERROR)])
def test_dlc_drains_pages_or_fails_without_partial_rows(ceiling, expected_status):
    client = PagedResults()
    result = DlcQueryExecutor(Settings(MAX_ROWS=ceiling), client)._read_result(
        "task_synthetic", "SELECT value FROM fixture", time.perf_counter(), time.monotonic() + 5, ceiling, {})
    assert result.status == expected_status
    assert len(result.rows) == (1201 if expected_status == Status.SUCCESS else 0)
    if expected_status == Status.SUCCESS:
        assert len(client.pages) == 2
        assert result.rows[-1] == {"value": 1200}
        assert not result.truncated


def test_dlc_page_failure_cannot_return_a_successful_prefix():
    with pytest.raises(RuntimeError, match="synthetic transport failure"):
        DlcQueryExecutor(Settings(MAX_ROWS=0), PagedResults(fail_second=True))._read_result(
            "task_synthetic", "SELECT value FROM fixture", time.perf_counter(), time.monotonic() + 5, 0, {})


@pytest.mark.parametrize("row_count,status", [(50000, Status.SUCCESS), (50001, Status.ERROR)])
def test_clickhouse_capacity_boundary_is_not_a_sql_limit(monkeypatch, row_count, status):
    rows = [{"value": value} for value in range(row_count)]
    monkeypatch.setattr(query_executor, "execute_clickhouse_json", lambda **kwargs: {
        "meta": [{"name": "value", "type": "UInt64"}], "data": rows, "rows": row_count,
    })
    credential = CredentialRef(user_union_id="on_synthetic", tchouse_account="synthetic",
        jdbc_url="jdbc:clickhouse://example.invalid:8123/default;user=synthetic;password=synthetic",
        password_secret_ref="memory://synthetic", datasource="tchouse-c")
    result = TChouseCQueryExecutor(Settings(MAX_ROWS=50000)).run(credential, "SELECT value FROM fixture", 10)
    assert result.status == status
    assert len(result.rows) == (row_count if status == Status.SUCCESS else 0)
    assert "LIMIT" not in result.sql

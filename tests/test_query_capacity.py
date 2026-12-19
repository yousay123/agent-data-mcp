from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.db import query_executor
from agent_data_mcp.db.query_executor import TChouseCQueryExecutor
from agent_data_mcp.datasources.dlc import DlcPrincipalResolver, DlcQueryExecutor
from agent_data_mcp.models.contracts import QueryResult, Status, UserContext
from tests.test_cluster_query_capacity import credential
from tests.test_dlc_datasource import FakeDlcClient, dlc_settings


@pytest.mark.parametrize("source", ["ck", "dlc"])
def test_queued_queries_acquire_exactly_one_slot_and_timeout_without_leaking(tmp_path, monkeypatch, source):
    settings = Settings(QUERY_MAX_CONCURRENCY=1, QUERY_QUEUE_WAIT_SECONDS=0.05)
    entered, release, waiting = Event(), Event(), Event()
    if source == "ck":
        executor = TChouseCQueryExecutor(settings)
        principal = credential()

        def execute(**kwargs):
            entered.set()
            assert release.wait(2)
            return {"data": [], "rows": 0}

        monkeypatch.setattr(query_executor, "execute_clickhouse_json", execute)
    else:
        settings = dlc_settings(tmp_path).model_copy(update={"query_max_concurrency": 1, "query_queue_wait_seconds": 0.05})
        client = FakeDlcClient()
        principal = DlcPrincipalResolver(settings, client).resolve(UserContext(union_id="on_user"))
        executor = DlcQueryExecutor(settings, client)

        def execute(*args, **kwargs):
            entered.set()
            assert release.wait(2)
            return QueryResult(status=Status.SUCCESS, query_id="synthetic", datasource="dlc", sql="SELECT 1")

        monkeypatch.setattr(executor, "_wait_result", execute)
    acquire = executor._slots.acquire

    def acquire_observed(*args, **kwargs):
        if entered.is_set():
            waiting.set()
        return acquire(*args, **kwargs)

    monkeypatch.setattr(executor._slots, "acquire", acquire_observed)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(executor.run, principal, "SELECT 1", 10)
        assert entered.wait(1)
        refused = executor.run(principal, "SELECT 1", 10)
        assert refused.error_code == "query_concurrency_limit"
        assert refused.rows == []
        executor.settings.query_queue_wait_seconds = 1
        waiting.clear()
        queued = pool.submit(executor.run, principal, "SELECT 1", 10)
        assert waiting.wait(1)
        assert not queued.done()
        release.set()
        assert first.result(timeout=2).status == Status.SUCCESS
        assert queued.result(timeout=2).status == Status.SUCCESS
    assert acquire(blocking=False)
    assert not acquire(blocking=False)
    executor._slots.release()


def test_complex_sql_with_many_ctes_is_not_rejected_at_old_byte_capacity():
    from agent_data_mcp.db.sql_guard import SqlGuard
    from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog

    sql = "WITH " + ", ".join(f"cte_{index} AS (SELECT '{'x' * 300}' AS value)" for index in range(70)) + " SELECT 1"
    assert len(sql.encode()) > 20_000
    result = SqlGuard(Settings(REQUIRE_PARTITION_FILTER=False), MemoryMetadataCatalog()).validate(UserContext(union_id="on_synthetic"), sql)
    assert result.status == Status.SUCCESS


def test_query_capacity_configuration_still_rejects_invalid_wait():
    with pytest.raises(ValueError):
        Settings(QUERY_QUEUE_WAIT_SECONDS=-1)

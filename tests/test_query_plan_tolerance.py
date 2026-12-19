"""Synthetic SQL uses literals and generated sequences only, no business records."""
import json
from dataclasses import replace
from pathlib import Path
from zipfile import ZipFile

import pytest

from agent_data_mcp.models.contracts import ColumnMeta, QueryResult, Status
from agent_data_mcp.query_plan import QueryPlanStore, RepairChainStore
from tests.test_query_plan import (
    APP_ID, DATASOURCE, HUMAN_AUDIT_CONTEXT, SESSION_ID, SQL, UNION_ID,
    build_service, issue_baseline_plan, run_with_plan,
)


@pytest.mark.parametrize("sql", ["SELECT  1", "SELECT\n1;", "/* note */ SELECT 1 -- tail\n;", "SELECT /* note */ 1;"])
def test_plan_accepts_only_format_changes_without_revalidation(sql, monkeypatch):
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    assert run_with_plan(service, issue_baseline_plan(service), sql=sql)["status"] == Status.SUCCESS
    assert not any(e.event_type in {"validate_sql", "plan_revalidated"} for e in events)


@pytest.mark.parametrize("left,right", [
    ("SELECT 'a  b'", "SELECT 'a b'"),
    ("SELECT 'a--b'", "SELECT 'a'"),
    ("SELECT '1'", "SELECT 1"),
    ("SELECT 1 + 2", "SELECT 12"),
    ("SELECT 1", "SELECT 2"),
    ("SELECT 1", "SELECT 1; SELECT 2"),
])
def test_plan_preserves_literal_values_and_semantic_changes(left, right):
    store = QueryPlanStore()
    pid = store.issue(UNION_ID, left, DATASOURCE, session_id=SESSION_ID, lark_app_id=APP_ID)
    assert store.consume(pid, union_id=UNION_ID, sql=right, datasource=DATASOURCE,
                         session_id=SESSION_ID, lark_app_id=APP_ID) == (False, "query_plan_sql_mismatch")


def test_stale_repair_chain_gets_current_scope_without_resetting_budget():
    clock = [0.0]
    store = RepairChainStore(3, clock=lambda: clock[0])
    first = store.prepare(UNION_ID, None, "turn-one")[2]
    current = store.prepare(UNION_ID, None, "turn-two")[2]
    store.record_failure(current)
    assert store.prepare(UNION_ID, first, "turn-two") == (True, "ok", current)
    assert store.remaining(current) == 2
    assert store.prepare("on_other", first, "turn-two")[1] == "repair_chain_identity_mismatch"
    clock[0] = 301
    ok, _, fresh = store.prepare(UNION_ID, first, "turn-one")
    assert ok and fresh not in {first, current} and store.remaining(fresh) == 3


@pytest.mark.parametrize("total,limit", [(9, 4), (4, 4), (3, 4)])
def test_caller_export_limit_writes_requested_rows_and_honest_receipt(tmp_path, total, limit):
    class Executor:
        def run(self, credential, sql, timeout_seconds, max_rows=None):
            self.max_rows = max_rows
            rows = [{"n": n} for n in range(min(total, max_rows))]
            return QueryResult(status=Status.SUCCESS, query_id="q_synthetic", datasource=DATASOURCE,
                               sql=sql, columns=[ColumnMeta(name="n", type="UInt64")], rows=rows,
                               row_count=len(rows), rows_before_limit_at_least=total)

    service = build_service()
    executor = Executor()
    settings = service.container.settings.model_copy(update={"export_outbox_dir": tmp_path})
    service.container = replace(service.container, executor=executor, settings=settings)
    result = service.export_query_to_excel_file(
        UNION_ID, "ou_example_user", SQL, request_lark_app_id=APP_ID,
        query_plan_id=issue_baseline_plan(service), audit_context=HUMAN_AUDIT_CONTEXT,
        max_export_rows=limit,
    )
    assert result["status"] == Status.SUCCESS, result
    assert result["file"]["row_count"] == min(total, limit)
    assert executor.max_rows == limit + 1
    receipt = json.loads(Path(result["receipt"]["path"]).read_text())
    assert receipt["row_count"] == min(total, limit)
    assert receipt["truncated"] is (total > limit)
    assert result["receipt"]["truncated"] is (total > limit)
    if total > limit:
        assert "已截断" in result["limit_notice"]
    with ZipFile(result["file"]["path"]) as archive:
        sheet = archive.read("xl/worksheets/sheet1.xml").decode()
    assert sheet.count('<row ') == min(total, limit) + 1


@pytest.mark.parametrize("entrance", ["run", "export"])
@pytest.mark.parametrize("missing", [False, True])
def test_revalidation_uses_real_guard_probe_and_current_permissions(monkeypatch, tmp_path, entrance, missing):
    from agent_data_mcp.db import sql_guard as guard_module
    from agent_data_mcp.metadata.catalog import TChouseCMetadataCatalog
    from tests.test_sql_guard import _clickhouse_http_error
    from agent_data_mcp.tools import service as service_module

    service = build_service()
    settings = service.container.settings.model_copy(update={
        "metadata_provider": "tchouse_c", "export_outbox_dir": tmp_path,
    })
    guard = replace(service.container.sql_guard, settings=settings,
                    catalog=TChouseCMetadataCatalog(settings))
    calls = []
    def probe(**kwargs):
        calls.append(kwargs)
        raise _clickhouse_http_error("ACCESS_DENIED", http_status=403)
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service.container = replace(service.container, settings=settings, sql_guard=guard)
    def must_not_execute(*args, **kwargs):
        pytest.fail("failed revalidation must not reach query execution")
    monkeypatch.setattr(service, "_execute_sql_for_user", must_not_execute)
    plan = issue_baseline_plan(service)
    if missing:
        service.query_plans._plans.clear()
    else:
        service.query_plans._plans[plan].issued_at -= 601
    if entrance == "run":
        result = run_with_plan(service, plan)
    else:
        result = service.export_query_to_excel_file(
            UNION_ID, "ou_example_user", SQL, request_lark_app_id=APP_ID,
            query_plan_id=plan, audit_context=HUMAN_AUDIT_CONTEXT,
        )
    assert result["status"] != Status.SUCCESS
    assert result["issues"][0]["code"] == "permission_denied"
    assert len(calls) == 1 and calls[0]["sql"].endswith("LIMIT 0")
    assert calls[0]["target"].user == "demo_tchouse_user"
    assert not any(e.event_type == "select" for e in events)
    audited = [e for e in events if e.event_type == "plan_revalidated"]
    assert len(audited) == 1 and audited[0].union_id == UNION_ID
    assert audited[0].detail["reason"] == ("missing" if missing else "expired")
    assert audited[0].detail["session_id"] == SESSION_ID
    assert SQL not in str(audited[0].detail)


@pytest.mark.parametrize("entrance", ["run", "export"])
def test_revalidation_executes_once_with_new_result_context(monkeypatch, tmp_path, entrance):
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    service.container = replace(service.container, settings=service.container.settings.model_copy(
        update={"export_outbox_dir": tmp_path}))
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    if entrance == "run":
        result = run_with_plan(service, "qplan_synthetic_missing")
        assert result["result_context"]["datasource"] == DATASOURCE
    else:
        result = service.export_query_to_excel_file(
            UNION_ID, "ou_example_user", SQL, request_lark_app_id=APP_ID,
            query_plan_id="qplan_synthetic_missing", audit_context=HUMAN_AUDIT_CONTEXT)
    assert result["status"] == Status.SUCCESS, result
    assert sum(e.event_type == "select" for e in events) == 1
    assert sum(e.event_type == "validate_sql" for e in events) == 1
    assert sum(e.event_type == "plan_revalidated" for e in events) == 1


@pytest.mark.parametrize("field,value,code", [
    ("union_id", "on_other", "query_plan_identity_mismatch"),
    ("session_id", "session_other", "query_plan_session_mismatch"),
    ("datasource", "tchouse-d", "query_plan_datasource_mismatch"),
    ("lark_app_id", "cli_other", "query_plan_app_mismatch"),
    ("task_id", "task_other", "query_plan_task_mismatch"),
])
def test_store_reports_existing_binding_mismatch_before_recovery(field, value, code):
    clock = [0.0]
    store = QueryPlanStore(clock=lambda: clock[0])
    binding = dict(union_id=UNION_ID, session_id=SESSION_ID, datasource=DATASOURCE,
                   lark_app_id=APP_ID, task_id=None, sql=SQL)
    plan = store.issue(**binding)
    clock[0] = 601
    binding[field] = value
    assert store.consume(plan, **binding) == (False, code)


def test_format_normalization_handles_composite_keywords_without_merging_values():
    from agent_data_mcp.query_plan import equivalent_sql
    assert equivalent_sql("SELECT 1 ORDER BY 1", "SELECT 1 ORDER\n BY 1; -- note", DATASOURCE)
    assert not equivalent_sql('SELECT "a  b"', 'SELECT "a b"', DATASOURCE)


def test_stale_repair_id_cannot_bypass_exhausted_current_chain():
    store = RepairChainStore(1)
    stale = store.prepare(UNION_ID, None, "old")[2]
    current = store.prepare(UNION_ID, None, "new")[2]
    store.record_failure(current)
    assert store.prepare(UNION_ID, stale, "new") == (False, "repair_chain_failure_limit", current)
    assert store.prepare(UNION_ID, "repair_unknown", "new") == (False, "repair_chain_failure_limit", current)


@pytest.mark.parametrize("entrance", ["run", "export"])
@pytest.mark.parametrize("code", ["column_level_requires_review", "table_access_denied"])
@pytest.mark.parametrize("missing", [False, True])
def test_revalidation_keeps_validation_review_decision(monkeypatch, tmp_path, entrance, code, missing):
    """Exercise a guard verdict through the real validate entry, never pre-approve it."""
    from agent_data_mcp.models.contracts import SqlValidationResult, ValidationIssue
    service = build_service()
    service.container = replace(service.container, settings=service.container.settings.model_copy(
        update={"export_outbox_dir": tmp_path}))
    seen = []
    class Guard:
        def validate(self, user, sql, datasource, **kwargs):
            seen.append((user.union_id, sql, datasource))
            return SqlValidationResult(status=Status.VALIDATION_ERROR, issues=[
                ValidationIssue(code=code, severity="error", message="synthetic review required")])
    service.container = replace(service.container, sql_guard=Guard())
    plan = "qplan_missing_review" if missing else issue_baseline_plan(service)
    context = {**HUMAN_AUDIT_CONTEXT, "session_id": "session_current"}
    if entrance == "run":
        result = run_with_plan(service, plan, audit_context=context)
    else:
        result = service.export_query_to_excel_file(
            UNION_ID, "ou_example_user", SQL, request_lark_app_id=APP_ID,
            query_plan_id=plan, audit_context=context)
    assert result["status"] == Status.VALIDATION_ERROR
    assert result["issues"][0]["code"] == code
    assert seen == [(UNION_ID, SQL, DATASOURCE)]
    assert set(service.query_plans._plans) == (set() if missing else {plan})


@pytest.mark.parametrize("sql,code", [
    ("SELECT * FROM remote('synthetic.invalid', 'synthetic', 'events')", "unsupported_table_function"),
    ("SELECT password FROM system.users", "restricted_system_columns"),
])
def test_missing_plan_still_runs_actual_sql_policy(sql, code):
    service = build_service()
    result = run_with_plan(service, "qplan_missing_policy", sql=sql)
    assert result["status"] == Status.VALIDATION_ERROR
    assert code in [issue["code"] for issue in result["issues"]]
    assert not service.query_plans._plans


def test_revalidation_does_not_transfer_old_repair_chain_or_approval():
    service = build_service()
    clock = [0.0]
    service.query_plans = QueryPlanStore(clock=lambda: clock[0])
    old_chain = service.repair_chains.prepare(UNION_ID, None, "turn_old")[2]
    for _ in range(3):
        service.repair_chains.record_failure(old_chain)
    plan = service.query_plans.issue(UNION_ID, SQL, DATASOURCE, old_chain,
        session_id=SESSION_ID, lark_app_id=APP_ID, result_context={"stale_approval": True})
    clock[0] = 601
    result = run_with_plan(service, plan,
        audit_context={**HUMAN_AUDIT_CONTEXT, "turn_id": "turn_new"})
    assert result["status"] == Status.SUCCESS
    assert result["repair_chain_id"] != old_chain
    assert result["repair_attempts_remaining"] == 3
    assert "stale_approval" not in result["result_context"]


def test_missing_plan_resolves_the_current_identity_not_its_previous_owner(monkeypatch):
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    plan = issue_baseline_plan(service)
    service.query_plans._plans.clear()
    service.container = replace(service.container, settings=service.container.settings.model_copy(
        update={"metadata_provider": "tchouse_c"}))
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    result = run_with_plan(service, plan, union_id="on_synthetic_unmapped")
    assert result["status"] != Status.SUCCESS
    assert result["issues"][0]["code"] == "account_mapping_unavailable"
    assert not any(e.event_type == "select" for e in events)
    event = next(e for e in events if e.event_type == "plan_revalidated")
    assert event.union_id == "on_synthetic_unmapped"
    assert event.detail["reason"] == "missing"
    assert event.status != Status.SUCCESS


def test_concurrent_revalidation_is_two_independent_calls(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    validations = []
    ready = Barrier(2)
    validate = service.validate_sql_for_user
    def independent_validate(*args, **kwargs):
        result = validate(*args, **kwargs)
        validations.append(result["query_plan_id"])
        ready.wait(5)
        return result
    monkeypatch.setattr(service, "validate_sql_for_user", independent_validate)
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: run_with_plan(service, "qplan_missing_concurrent"), range(2)))
    assert len(set(validations)) == 2
    assert all(result["status"] == Status.SUCCESS for result in results)
    assert sum(e.event_type == "validate_sql" for e in events) == 2
    assert sum(e.event_type == "select" for e in events) == 2


def test_revalidation_uses_a_new_plan_without_transferring_old_state():
    service = build_service()
    plan = issue_baseline_plan(service, execution_mode="compare")
    result = run_with_plan(service, plan, audit_context={**HUMAN_AUDIT_CONTEXT, "session_id": "session_new"})
    assert result["status"] == Status.SUCCESS
    assert result["query_plan_execution_mode"] == "single"
    assert result["query_plan_run_index"] == 1
    # The previous caller may still use its original, independently bound plan.
    original = run_with_plan(service, plan)
    assert original["status"] == Status.SUCCESS
    assert original["query_plan_execution_mode"] == "compare"
    assert original["query_plan_run_index"] == 1


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("entrance", ["run", "export"])
def test_revalidation_uses_current_table_permissions_not_previous_owner(monkeypatch, tmp_path, missing, entrance):
    from agent_data_mcp.db import sql_guard as guard_module
    from agent_data_mcp.metadata.catalog import TChouseCMetadataCatalog
    from agent_data_mcp.models.contracts import CredentialRef
    from agent_data_mcp.tools import service as service_module
    from tests.test_sql_guard import _clickhouse_http_error
    service = build_service()
    settings = service.container.settings.model_copy(update={
        "metadata_provider": "tchouse_c", "export_outbox_dir": tmp_path,
        "require_partition_filter": False,
    })
    class Credentials:
        def resolve(self, user, datasource):
            account = "old_actor" if user.union_id == UNION_ID else "current_actor"
            return CredentialRef(user_union_id=user.union_id, tchouse_account=account,
                jdbc_url=f"jdbc:clickhouse://synthetic.example.invalid:8123/default;user={account};password=dummy",
                password_secret_ref="memory://synthetic", datasource=datasource)
    guard = replace(service.container.sql_guard, settings=settings,
                    catalog=TChouseCMetadataCatalog(settings))
    service.container = replace(service.container, settings=settings, sql_guard=guard, credentials=Credentials())
    probes = []
    def probe(**kwargs):
        probes.append(kwargs["target"].user)
        if kwargs["target"].user == "current_actor":
            raise _clickhouse_http_error("ACCESS_DENIED", http_status=403)
        return {"meta": [], "data": [], "rows": 0}
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    sql = "SELECT value FROM synthetic.metrics"
    prior = service.validate_sql_for_user(UNION_ID, "ou_previous", sql,
        request_lark_app_id=APP_ID, audit_context=HUMAN_AUDIT_CONTEXT)
    assert prior["status"] == Status.SUCCESS
    plan = prior["query_plan_id"]
    if missing:
        service.query_plans._plans.clear()
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    def must_not_execute(*args, **kwargs):
        pytest.fail("current caller denied during full validation must not execute")
    monkeypatch.setattr(service, "_execute_sql_for_user", must_not_execute)
    if entrance == "run":
        result = service.run_query_for_user("on_current", "ou_current", sql,
            request_lark_app_id=APP_ID, query_plan_id=plan, audit_context=HUMAN_AUDIT_CONTEXT)
    else:
        result = service.export_query_to_excel_file("on_current", "ou_current", sql,
            request_lark_app_id=APP_ID, query_plan_id=plan, audit_context=HUMAN_AUDIT_CONTEXT)
    assert result["status"] == Status.VALIDATION_ERROR
    assert result["issues"][0]["code"] == "permission_denied"
    assert probes == ["old_actor", "current_actor"]
    audit = next(e for e in events if e.event_type == "plan_revalidated")
    assert audit.union_id == "on_current" and audit.feishu_user_id == "ou_current"
    assert audit.detail["reason"] == ("missing" if missing else "binding_mismatch")
    assert not any(e.event_type == "select" for e in events)


@pytest.mark.parametrize("change", [
    {"audit_context": {**HUMAN_AUDIT_CONTEXT, "session_id": "session_current"}},
    {"app_id": "cli_current"},
    {"sql": "SELECT 2"},
])
def test_binding_mismatch_success_uses_current_context_and_audit(monkeypatch, change):
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    plan = issue_baseline_plan(service)
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    result = run_with_plan(service, plan, **change)
    assert result["status"] == Status.SUCCESS
    assert result["query_plan_run_index"] == 1
    audit = next(e for e in events if e.event_type == "plan_revalidated")
    assert audit.detail["reason"] == "binding_mismatch"
    assert audit.detail["session_id"] == change.get("audit_context", HUMAN_AUDIT_CONTEXT)["session_id"]
    assert audit.lark_app_id == change.get("app_id", APP_ID)
    assert sum(e.event_type == "validate_sql" for e in events) == 1
    assert sum(e.event_type == "select" for e in events) == 1


def test_datasource_mismatch_validates_and_executes_current_adapter(monkeypatch):
    from agent_data_mcp.datasources.registry import DataSourceAdapter, DataSourceRegistry
    from agent_data_mcp.models.contracts import CredentialRef
    from agent_data_mcp.tools import service as service_module
    service = build_service()
    original = service._data_source_adapter(DATASOURCE)
    class Credentials:
        def resolve(self, user, datasource):
            return CredentialRef(user_union_id=user.union_id, tchouse_account="current_source_actor",
                jdbc_url="jdbc:mysql://synthetic.example.invalid:9030/default;user=current_source_actor;password=dummy",
                password_secret_ref="memory://synthetic", datasource=datasource)
    current = DataSourceAdapter(datasource="tchouse-d", adapter="synthetic",
        credentials=Credentials(), sql_guard=replace(original.sql_guard, datasource="tchouse-d", dialect="mysql"),
        executor=original.executor)
    service.container = replace(service.container, data_sources=DataSourceRegistry([original, current]))
    plan = issue_baseline_plan(service)
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    result = run_with_plan(service, plan, datasource="tchouse-d")
    assert result["status"] == Status.SUCCESS
    assert result["datasource"] == "tchouse-d"
    event = next(e for e in events if e.event_type == "plan_revalidated")
    assert event.detail["reason"] == "binding_mismatch"
    assert event.detail["datasource"] == "tchouse-d"
    assert sum(e.event_type == "validate_sql" for e in events) == 1


def test_dlc_format_comparison_uses_the_service_presto_dialect():
    from agent_data_mcp.config import Settings
    from agent_data_mcp.db.sql_guard import SqlGuard
    from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog
    from agent_data_mcp.models.contracts import UserContext
    # In Presto the trailing backslash is literal, not a quote escape.
    sql = "SELECT 'literal" + chr(92) + "' AS value"
    guard = SqlGuard(settings=Settings(METADATA_PROVIDER="memory"),
        catalog=MemoryMetadataCatalog(), datasource="dlc", dialect="presto")
    assert guard.validate(UserContext(union_id=UNION_ID), sql, "dlc").status == Status.SUCCESS
    store = QueryPlanStore()
    plan = store.issue(UNION_ID, sql, "dlc", session_id=SESSION_ID, lark_app_id=APP_ID)
    assert store.consume(plan, union_id=UNION_ID, sql="\n" + sql + "; -- synthetic note",
        datasource="dlc", session_id=SESSION_ID, lark_app_id=APP_ID) == (True, "ok")

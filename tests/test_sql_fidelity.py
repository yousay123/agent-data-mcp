"""Independently synthetic function calls, sequences and identifiers only."""
from io import BytesIO
from urllib.error import HTTPError

import pytest
import sqlglot
from sqlglot import exp

from agent_data_mcp.config import Settings
from agent_data_mcp.db import sql_guard as guard_module
from agent_data_mcp.db.sql_guard import SqlGuard
from agent_data_mcp.db.sql_parser import parse_one_sql
from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog, TChouseCMetadataCatalog
from agent_data_mcp.models.contracts import QueryResult, Status
from agent_data_mcp.result_context import canonical_result_context
from tests.test_query_plan import APP_ID, HUMAN_AUDIT_CONTEXT, UNION_ID, build_service
from tests.test_sql_guard import _user, _credential


FUNCTIONS = ["toStartOfMinute", "toStartOfHour", "toStartOfDay", "toStartOfMonth", "toMonday"]


@pytest.mark.parametrize("function", FUNCTIONS)
def test_native_function_survives_guard_context_and_execution(monkeypatch, function):
    sql = f"SELECT {function}(toDateTime(number)) AS bucket FROM numbers(4) LIMIT 3"
    service = build_service()
    seen = []

    def execute(credential, sql, timeout_seconds, max_rows=None):
        seen.append((credential.user_union_id, sql))
        return QueryResult(status=Status.SUCCESS, query_id="q_synthetic", datasource="tchouse-c",
                           sql=sql, columns=[], rows=[], row_count=0)

    monkeypatch.setattr(service.container.executor, "run", execute)
    validated = service.validate_sql_for_user(UNION_ID, "ou_example_user", sql,
        request_lark_app_id=APP_ID, audit_context=HUMAN_AUDIT_CONTEXT)
    assert validated["status"] == Status.SUCCESS
    normalized = validated["normalized_sql"]
    assert f"{function}(" in normalized and "dateTrunc" not in normalized
    result = service.run_query_for_user(UNION_ID, "ou_example_user", sql,
        request_lark_app_id=APP_ID, audit_context=HUMAN_AUDIT_CONTEXT,
        query_plan_id=validated["query_plan_id"])
    assert result["status"] == Status.SUCCESS
    assert seen == [(UNION_ID, normalized)]
    assert f"{function}(" in result["result_context"]["metric_expressions"][0]


def test_date_diff_unit_arguments_and_cast_are_preserved():
    sql = "SELECT dateDiff('day', start_time, end_time), value::Int64 FROM synthetic.events LIMIT 3"
    expression = parse_one_sql(sql)
    rendered = expression.sql(dialect="clickhouse")
    assert "dateDiff('day', start_time, end_time)" in rendered
    assert "CAST(value AS Int64)" in rendered
    context = canonical_result_context(rendered, datasource="tchouse-c",
        tables=["synthetic.events"], referenced_columns=["start_time", "end_time", "value"])
    assert context["metric_expressions"][0] == "dateDiff('day', start_time, end_time)"
    assert {c.name for c in expression.find_all(exp.Column)} == {"start_time", "end_time", "value"}
    # A shared parse must not mutate sqlglot's global dialect/function registry.
    assert "dateTrunc" in sqlglot.parse_one("SELECT toStartOfDay(stamp)", read="clickhouse").sql(dialect="clickhouse")


@pytest.mark.parametrize("call", ["median(value)", "argMax(value, weight)", "ceil(value)", "floor(value)", "quantile(0.25)(value)", "groupConcat(value, '|')", "groupConcat('|')(value)"])
def test_ordinary_dialect_parser_shortcuts_do_not_rename_functions(call):
    expression = parse_one_sql(f"SELECT {call} FROM synthetic.events")
    assert expression.sql(dialect="clickhouse") == f"SELECT {call} FROM synthetic.events"


@pytest.mark.parametrize("sql", [
    "SELECT CAST(value AS Nullable(Int64)) FROM synthetic.events",
    "SELECT TRIM(BOTH 'x' FROM label) FROM synthetic.events",
    "SELECT SUBSTRING(label FROM 2 FOR 3) FROM synthetic.events",
])
def test_sql_grammar_forms_remain_parseable(sql):
    expression = parse_one_sql(sql)
    assert {t.name for t in expression.find_all(exp.Table)} == {"events"}
    assert {c.name for c in expression.find_all(exp.Column)} & {"value", "label"}
    assert isinstance(parse_one_sql(expression.sql(dialect="clickhouse")), exp.Select)


@pytest.mark.parametrize("call,column", [
    ("numbers(4)", "number"), ("numbers_mt(4)", "number"),
    ("zeros(4)", "zero"), ("zeros_mt(4)", "zero"),
    ("generateSeries(2, 8)", "generate_series"), ("generate_series(2, 8, 2)", "generate_series"),
])
def test_numeric_generators_still_use_the_callers_permission_probe(monkeypatch, call, column):
    seen = []
    def probe(target, sql, query_id, timeout_seconds):
        seen.append((target.user, sql))
        return {"data": []}
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    settings = Settings(METADATA_PROVIDER="tchouse_c", REQUIRE_PARTITION_FILTER=False)
    guard = SqlGuard(settings, TChouseCMetadataCatalog(settings))
    result = guard.validate(_user(), f"SELECT {column} FROM {call} LIMIT 3", credential=_credential())
    assert result.status == Status.SUCCESS
    assert result.tables == []
    assert len(seen) == 1 and seen[0][0] == _credential().tchouse_account
    assert call in seen[0][1] and "LIMIT 0" in seen[0][1]
    def denied(*args, **kwargs):
        raise HTTPError('https://synthetic.invalid',403,'denied',{},BytesIO(b'DB::Exception: denied (ACCESS_DENIED) (version 99.1)'))
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", denied)
    refused = guard.validate(_user(), f"SELECT {column} FROM {call}", credential=_credential())
    assert refused.status == Status.VALIDATION_ERROR and refused.issues[0].code == "permission_denied"


@pytest.mark.parametrize("source", [
    "remote('synthetic.invalid', 'synthetic', 'events')", "url('https://synthetic.invalid/data')",
    "s3('https://synthetic.invalid/object')", "mysql('synthetic.invalid', 'synthetic', 'events', 'user', 'placeholder')",
    "file('synthetic.csv')", "synthetic.numbers(4)", "futureGenerator(4)",
])
def test_only_unqualified_numeric_generators_are_allowed(source):
    result = SqlGuard(Settings(REQUIRE_PARTITION_FILTER=False), MemoryMetadataCatalog()).validate(_user(), f"SELECT * FROM {source}")
    assert result.status == Status.VALIDATION_ERROR
    assert any(i.code == "unsupported_table_function" for i in result.issues)


def test_generator_subquery_cannot_hide_a_physical_or_external_source():
    guard = SqlGuard(Settings(REQUIRE_PARTITION_FILTER=False), MemoryMetadataCatalog(tables=[]))
    result = guard.validate(_user(), "SELECT * FROM numbers((SELECT count() FROM synthetic.secret_events))")
    assert result.status == Status.VALIDATION_ERROR
    assert result.tables == ["synthetic.secret_events"]
    result = guard.validate(_user(), "SELECT * FROM numbers((SELECT count() FROM url('https://synthetic.invalid/data')))")
    assert any(i.code == "unsupported_table_function" for i in result.issues)
    result = guard.validate(_user(), "SELECT * FROM numbers((SELECT count() FROM system.grants))")
    assert any(i.code == "restricted_access_metadata" for i in result.issues)


@pytest.mark.parametrize("sql,code", [
    ("SELECT * FROM numbers(4); DELETE FROM synthetic.events", "multiple_statements"),
    ("INSERT INTO synthetic.events SELECT * FROM numbers(4)", None),
    ("SELECT * FROM numbers(4) SETTINGS max_threads = 2", "query_settings_not_allowed"),
    ("SELECT * FROM system.users", "restricted_system_columns"),
    ("SELECT password FROM system.users", "restricted_system_columns"),
])
def test_preserved_function_parsing_keeps_existing_safety_rules(sql, code):
    result = SqlGuard(Settings(REQUIRE_PARTITION_FILTER=False), MemoryMetadataCatalog()).validate(_user(), sql)
    assert result.status == Status.VALIDATION_ERROR
    if code is not None:
        assert any(i.code == code for i in result.issues)


@pytest.mark.parametrize("projection,allowed", [
    ("count(*)", True),
    ("tuple(*)", False),
    ("toJSONString(*)", False),
    ("count(*, name)", False),
])
def test_system_users_star_only_allows_single_argument_count(monkeypatch, projection, allowed):
    # System metadata identifiers exercise the guard; no account rows are read.
    probes = []

    def probe(*args, **kwargs):
        probes.append(True)
        return {"data": []}

    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    settings = Settings(METADATA_PROVIDER="tchouse_c", REQUIRE_PARTITION_FILTER=False)
    guard = SqlGuard(settings, TChouseCMetadataCatalog(settings))
    result = guard.validate(_user(), f"SELECT {projection} FROM system.users", credential=_credential())

    if allowed:
        assert result.status == Status.SUCCESS
        assert len(probes) == 1
    else:
        assert result.status == Status.VALIDATION_ERROR
        assert any(issue.code == "restricted_system_columns" for issue in result.issues)
        assert probes == []


@pytest.mark.parametrize("name,code", [("SYNTHETIC_NEW_ENGINE_FAILURE", "sql_error"),
    ("ACCESS_DENIED", "permission_denied"), ("MEMORY_LIMIT_EXCEEDED", "resource_limit_exceeded"),
    ("TIMEOUT_EXCEEDED", "resource_limit_exceeded")])
def test_engine_named_errors_keep_permission_resource_priority_and_masking(monkeypatch, name, code):
    def fail(*args, **kwargs):
        text = f"DB::Exception: Unknown identifier synthetic_field with 'SYNTHETIC_LITERAL' 321.75 ({name}) (version 99.1)"
        raise HTTPError('https://synthetic.invalid',500,'failed',{},BytesIO(text.encode()))
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", fail)
    settings = Settings(METADATA_PROVIDER="tchouse_c", REQUIRE_PARTITION_FILTER=False)
    guard = SqlGuard(settings, TChouseCMetadataCatalog(settings))
    result = guard.validate(_user(), "SELECT synthetic_field FROM numbers(4)", credential=_credential())
    issue = result.issues[0]
    assert issue.code == code and issue.ck_error_name == name
    assert "synthetic_field" in issue.masked_message
    assert "SYNTHETIC_LITERAL" not in issue.masked_message and "321.75" not in issue.masked_message

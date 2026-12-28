import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.db.permission_metadata import classify_ck_permission_metadata
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.tools.service import DataMcpService
from tests.test_query_plan import APP_ID, DATASOURCE, HUMAN_AUDIT_CONTEXT, OPEN_ID, SESSION_ID, UNION_ID, build_service

USERS_SQL = (
    "SELECT name, default_roles_all, default_roles_list, default_roles_except FROM system.users "
    "WHERE name IN ('synthetic_account_a', 'synthetic_account_b')"
)
TABLES_SQL = (
    "SELECT database, name, engine FROM system.tables "
    "WHERE database = 'synthetic_db' AND name IN ('synthetic_a', 'synthetic_b')"
)
BUSINESS_SQL = "SELECT synthetic_value FROM synthetic_db.synthetic_a"
FORBIDDEN_SQL = [
    BUSINESS_SQL,
    "SELECT * FROM system.users",
    "SELECT name, auth_params FROM system.users",
    "SELECT name FROM system.users WHERE auth_params = 'synthetic'",
    "SELECT name FROM system.users ORDER BY host_ip",
    "SELECT name FROM system.users JOIN synthetic_db.synthetic_a ON 1 = 1",
    "SELECT name FROM system.users UNION ALL SELECT synthetic_value FROM synthetic_db.synthetic_a",
    "WITH synthetic_value AS name SELECT name FROM system.users",
    "SELECT name FROM system.users WHERE name IN (SELECT synthetic_value FROM synthetic_db.synthetic_a)",
    "SELECT dictGet('synthetic_dict', 'synthetic_attr', name) FROM system.users",
    "SELECT name FROM system.users SETTINGS max_threads = 2",
    "SELECT name FROM system.users; SELECT name FROM system.tables",
    "SELECT name FROM system.users FORMAT JSON",
    "SELECT name FROM system.grants",
    "SELECT name FROM system.tables",
    "SELECT name FROM system.tables WHERE database='synthetic_db'",
    "SELECT name FROM system.tables WHERE database='synthetic_db' OR name='synthetic_a'",
    "SELECT engine_full FROM system.tables WHERE database='synthetic_db' AND name='synthetic_a'",
    "SELECT name FROM system.tables WHERE database='synthetic_db' AND name LIKE 'synthetic%'",
]


@pytest.mark.parametrize("sql", FORBIDDEN_SQL)
def test_only_bounded_permission_metadata_is_classified(sql):
    assert classify_ck_permission_metadata(sql, 32000) is None


@pytest.mark.parametrize(
    ("sql", "table"),
    [(USERS_SQL, "system.users"), (TABLES_SQL, "system.tables"),
     ("SELECT count(*) FROM system.users", "system.users"),
     ("SELECT count() FROM system.users", "system.users"),
     ("SELECT 1 FROM system.tables WHERE database='synthetic_db' AND name='synthetic_a' LIMIT 1",
      "system.tables")],
)
def test_metadata_sql_is_classified_and_normalized(sql, table):
    classified = classify_ck_permission_metadata(f"-- synthetic note\n{sql}", 32000)
    assert classified is not None
    assert classified[0] == table
    assert "synthetic note" not in classified[1]
    assert classify_ck_permission_metadata(classified[1], 32000) == classified


def test_metadata_execution_reuses_identity_and_plan_and_keeps_business_plan_unconsumed(monkeypatch, tmp_path):
    service = DataMcpService(build_container(Settings(
        METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory",
        DATA_MCP_PERMISSION_MAPPING_FILE=tmp_path / "unavailable.json",
    )))
    calls = []

    def execute(user, sql, datasource, account, audit, repair_chain):
        calls.append((user.union_id, user.feishu_user_id, user.lark_app_id, sql, datasource, account))
        result = {"status": "success", "datasource": datasource, "query_id": "synthetic_query"}
        if sql == BUSINESS_SQL:
            rows = [{"synthetic_value": 177}]
        elif "system.tables" in sql:
            rows = [{"database": "synthetic_db", "name": "synthetic_a", "engine": "MergeTree"}]
        else:
            rows = [{"name": "synthetic_account_a"}]
        return {
            **result, "columns": [{"name": name, "type": "String"} for name in rows[0]],
            "rows": rows, "row_count": len(rows), "sql": sql,
            "sql_account_binding": {"account_bound": True}, "debug": "PRIVATE_SYNTHETIC_DETAIL",
        }

    monkeypatch.setattr(service, "_execute_sql_for_user", execute)
    common = {
        "request_user_union_id": "on_synthetic_actor",
        "request_user_open_id": "ou_synthetic_actor",
        "request_lark_app_id": "cli_synthetic",
        "audit_context": {"sender_type": "user", "session_id": "synthetic_session"},
    }

    def issue(sql):
        return service.query_plans.issue(
            common["request_user_union_id"], sql, "tchouse-c",
            session_id="synthetic_session", lark_app_id=common["request_lark_app_id"],
        )

    business_plan = issue(BUSINESS_SQL)
    assert service.run_query_for_user(
        **common, sql=BUSINESS_SQL, query_plan_id=business_plan, permission_metadata_only=True,
    )["error_code"] == "isolated_delivery_required"
    for sql in FORBIDDEN_SQL:
        result = service.run_query_for_user(
            **common, sql=sql, query_plan_id="rejected_before_plan", permission_metadata_only=True,
        )
        assert result["error_code"] == "isolated_delivery_required"
        assert "rows" not in result
    assert not calls

    from_bot = {**common, "audit_context": {"sender_type": "bot", "session_id": "synthetic_session"}}
    assert service.run_query_for_user(
        **from_bot, sql=USERS_SQL, query_plan_id=issue(USERS_SQL), permission_metadata_only=True,
    )["status"] != "success"
    assert not calls

    for sql, table in [(USERS_SQL, "system.users"), (TABLES_SQL, "system.tables")]:
        result = service.run_query_for_user(
            **common, sql=sql, query_plan_id=issue(sql), permission_metadata_only=True,
        )
        assert result["permission_metadata_table"] == table and result["rows"]
        assert not {"sql", "sql_account_binding", "result_context", "debug"} & result.keys()
        assert calls[-1][:3] == ("on_synthetic_actor", "ou_synthetic_actor", "cli_synthetic")
        assert calls[-1][4:] == ("tchouse-c", None)
    # Ordinary delivery can still use the original plan. No metadata marker or
    # narrow projection applies to the existing run endpoint.
    business = service.run_query_for_user(**common, sql=BUSINESS_SQL, query_plan_id=business_plan)
    assert business["rows"] == [{"synthetic_value": 177}]
    assert "permission_metadata_table" not in business


def test_permission_metadata_delivery_rejects_all_nodes_without_consuming_plan(monkeypatch):
    service = build_service()
    plan_id = service.query_plans.issue(
        UNION_ID, TABLES_SQL, DATASOURCE, session_id=SESSION_ID, lark_app_id=APP_ID, all_nodes=True,
    )
    executions = []

    def execute(*_args, all_nodes=False, **_kwargs):
        executions.append(all_nodes)
        return {"status": "success", "rows": []}

    monkeypatch.setattr(service, "_execute_sql_for_user", execute)
    request = dict(
        request_user_union_id=UNION_ID, request_user_open_id=OPEN_ID, request_lark_app_id=APP_ID,
        audit_context=HUMAN_AUDIT_CONTEXT, sql=TABLES_SQL, datasource=DATASOURCE,
        query_plan_id=plan_id, all_nodes=True,
    )

    rejected = service.run_query_for_user(**request, permission_metadata_only=True)
    assert rejected["status"] == "validation_error"
    assert rejected["issues"][0]["code"] == "isolated_delivery_required"
    assert "rows" not in rejected
    assert executions == []

    ordinary = service.run_query_for_user(**request)
    assert ordinary["status"] == "success"
    assert executions == [True]

import json
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import BytesIO
from threading import Thread
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.db import query_executor
from agent_data_mcp.db.cluster_query import all_node_query_issue, execute_all_nodes
from agent_data_mcp.db.query_executor import ClickHouseJdbcTarget, TChouseCQueryExecutor
from agent_data_mcp.models.contracts import ColumnMeta, CredentialRef, Status, TableMeta
from tests.test_access_audit import CONFIG, ENTRY, NODE_IDS, NODES
from tests.test_query_plan import APP_ID, HUMAN_AUDIT_CONTEXT, OPEN_ID, UNION_ID, build_service

SQL = "SELECT query_id AS _source_node FROM system.query_log LIMIT 2"
CREDENTIAL = CredentialRef(
    user_union_id=UNION_ID, datasource="tchouse-c", tchouse_account="sample_reader",
    jdbc_url="http://entry.example.invalid:8123/default?user=sample_reader&password=synthetic-secret",
    password_secret_ref="memory://sample",
)


@pytest.mark.parametrize("sql", [
    "SELECT * FROM system.query_log",
    "WITH logs AS (SELECT * FROM system.query_log) SELECT * FROM logs",
    "SELECT count() FROM system.query_log UNION ALL SELECT count() FROM system.tables",
    "SELECT * FROM system.query_log WHERE query_id IN (SELECT name FROM system.tables)",
])
def test_all_node_sql_accepts_only_scoped_system_reads(sql):
    assert all_node_query_issue(Settings(), "tchouse-c", sql) is None


@pytest.mark.parametrize("sql", [
    "SELECT 1",
    "SELECT * FROM example.fixture",
    "SELECT * FROM query_log",
    "SELECT * FROM other.system.query_log",
    "SELECT * FROM system.query_log JOIN example.fixture USING (query_id)",
    "SELECT * FROM system.query_log WHERE query_id IN (SELECT id FROM example.fixture)",
    "SELECT * FROM system.query_log WHERE query_id IN example.fixture",
    "SELECT * FROM system.query_log UNION ALL SELECT * FROM example.fixture",
    "WITH sample_rows AS (SELECT * FROM example.fixture) SELECT * FROM sample_rows",
    "SELECT * FROM system.query_log JOIN (WITH sample_rows AS (SELECT * FROM system.tables) "
    "SELECT name FROM sample_rows) AS ok ON true WHERE query_id IN (SELECT name FROM sample_rows)",
    "SELECT * FROM clusterAllReplicas('sample_cluster', system.query_log)",
    "SELECT dictGet('example.fixture', 'name', 1) FROM system.query_log",
])
def test_all_node_sql_rejects_other_sources(sql):
    assert all_node_query_issue(Settings(), "tchouse-c", sql)[0] == "all_nodes_system_tables_required"


class FakeHttpResponse(BytesIO):
    def __init__(self, body, display_name):
        super().__init__(json.dumps(body).encode("utf-8"))
        self.headers = {}
        if display_name:
            self.headers["X-ClickHouse-Server-Display-Name"] = display_name


@pytest.fixture
def database(monkeypatch):
    calls = []
    options = {}

    def open_query(request, timeout):
        url = urlsplit(request.full_url)
        params = parse_qs(url.query)
        assert params["readonly"] == ["2"]
        assert params["result_overflow_mode"] == ["throw"]
        assert request.get_header("X-clickhouse-user") == CREDENTIAL.tchouse_account
        assert request.get_header("X-clickhouse-key") == "synthetic-secret"
        assert request.get_header("X-clickhouse-key") not in request.full_url
        assert 0 < timeout <= 10
        sql = request.data.decode("utf-8")
        assert sql.endswith(" FORMAT JSON")
        node = 0 if url.hostname == "entry.example.invalid" else [
            urlsplit(item["endpoint"]).hostname for item in NODES
        ].index(url.hostname)
        name = NODES[node]["hostname"]
        if "FROM system.clusters" in sql:
            faults = options.get("topology_fault")
            if node == 1 and faults == "wrong_account":
                account = "sample_other"
            else:
                account = CREDENTIAL.tchouse_account
            data = [{
                "audit_host": name, "audit_user": account, "shard_num": 1, "replica_num": index + 1,
                "host_name": item["hostname"], "port": 9000, "is_local": int(index == node),
            } for index, item in enumerate(NODES)]
            if node == 1 and faults == "missing_node":
                data.pop()
            return FakeHttpResponse({"data": data}, name)
        calls.append((url.hostname, sql))
        if node == 1 and options.get("node_failed"):
            raise URLError(ConnectionRefusedError())
        # The fixture models a restricted account: the same generated own row
        # appears on each node, while a different account's row is never emitted.
        # It tests caller forwarding and preservation, not live server grants.
        records = [(CREDENTIAL.tchouse_account, "own-1"), ("sample_other", "other-2")]
        rows = [{"_source_node": key + options.get("padding", "")} for owner, key in records
                if owner == request.get_header("X-clickhouse-user")]
        column_type = "Nullable(String)" if node == 1 and options.get("schema_mismatch") else "String"
        columns = [{"name": "_source_node", "type": column_type}]
        if node == 1 and options.get("wrong_response"):
            name = NODES[0]["hostname"]
        return FakeHttpResponse(
            {"data": rows, "meta": columns, "rows": len(rows)},
            None if options.get("strip_response_header") else name,
        )

    monkeypatch.setattr(query_executor, "urlopen", open_query)
    monkeypatch.setattr(query_executor, "_open_direct", open_query)
    return calls, options


def run_cluster(**settings):
    cfg = Settings(
        DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES=json.dumps(CONFIG), **settings,
    )
    return execute_all_nodes(TChouseCQueryExecutor(cfg), CREDENTIAL, SQL, 10, None,
                             service_limit=None, user_limit=2)


def test_all_nodes_returns_duplicates_with_collision_free_source_labels(database):
    calls, _ = database
    result = run_cluster()
    assert result.status == Status.SUCCESS
    assert result.source_nodes == NODE_IDS
    assert result.source_node_column == "_source_node_2"
    assert result.rows == [
        {"_source_node": "own-1", "_source_node_2": node} for node in NODE_IDS
    ]
    assert calls == [(urlsplit(node["endpoint"]).hostname, SQL + " FORMAT JSON") for node in NODES]


@pytest.mark.parametrize(("options", "code"), [
    ({"node_failed": True}, "datasource_unreachable"),
    ({"schema_mismatch": True}, "all_nodes_schema_mismatch"),
    ({"wrong_response": True}, "all_nodes_node_identity_unverified"),
    ({"topology_fault": "wrong_account"}, "all_nodes_topology_or_response_unverified"),
    ({"topology_fault": "missing_node"}, "all_nodes_topology_or_response_unverified"),
])
def test_all_nodes_returns_no_partial_result(database, options, code):
    _, faults = database
    faults.update(options)
    result = run_cluster()
    assert result.status == Status.ERROR
    assert result.failed_node == NODE_IDS[1]
    assert result.error_code == code
    assert not result.rows and not result.columns
    assert result.row_count == 0


def test_direct_node_query_does_not_follow_http_redirect():
    requests = []

    class RedirectingNode(BaseHTTPRequestHandler):
        def do_POST(self):
            requests.append(("POST", urlsplit(self.path).path))
            self.send_response(HTTPStatus.SEE_OTHER)
            self.send_header("Location", "/redirected")
            self.end_headers()

        def do_GET(self):
            requests.append(("GET", urlsplit(self.path).path))
            payload = {
                "data": [{"_source_node": "synthetic-row"}],
                "meta": [{"name": "_source_node", "type": "String"}],
                "rows": 1,
            }
            self.send_response(HTTPStatus.OK)
            self.end_headers()
            self.wfile.write(json.dumps(payload).encode("utf-8"))

    with HTTPServer(("127.0.0.1", 0), RedirectingNode) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            target = ClickHouseJdbcTarget(
                endpoint=f"http://127.0.0.1:{server.server_port}/node",
                database="default",
                user=CREDENTIAL.tchouse_account,
                password="test-only",
            )
            result = TChouseCQueryExecutor(Settings()).run(CREDENTIAL, SQL, 5, node_target=target)
        finally:
            server.shutdown()
            worker.join()

    assert requests == [("POST", "/node")]
    assert result.status == Status.ERROR
    assert result.error_code == "http_303"
    assert result.rows == []


@pytest.mark.parametrize(("setting", "limit", "code"), [
    ("MAX_ROWS", 1, "query_result_row_limit_exceeded"),
    ("DATA_MCP_QUERY_MAX_RESPONSE_BYTES", 760, "query_result_byte_limit_exceeded"),
])
def test_total_caps_apply_to_merged_results(database, setting, limit, code):
    _, options = database
    options["padding"] = "n" * 350 if setting.endswith("BYTES") else ""
    result = run_cluster(**{setting: limit})
    assert result.status == Status.ERROR
    assert result.error_code == code
    assert result.row_count == 0 and result.rows == []


def test_missing_configuration_does_not_execute_single_node(database):
    calls, _ = database
    result = execute_all_nodes(TChouseCQueryExecutor(Settings()), CREDENTIAL, SQL, 10, None,
                               service_limit=None, user_limit=2)
    assert result.error_code == "all_nodes_not_configured"
    assert not calls


def test_account_binding_must_match_before_fanout(database):
    calls, _ = database
    settings = Settings(DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES=json.dumps(CONFIG))
    credential = CREDENTIAL.model_copy(update={"tchouse_account": "sample_mismatch"})
    result = execute_all_nodes(TChouseCQueryExecutor(settings), credential, SQL, 10, None,
                               service_limit=None, user_limit=2)
    assert result.error_code == "all_nodes_account_mismatch"
    assert not calls


@pytest.mark.parametrize("missing_header", [False, True])
def test_default_query_uses_the_original_response_for_node_information(database, missing_header):
    calls, options = database
    options["strip_response_header"] = missing_header
    result = TChouseCQueryExecutor(Settings()).run(CREDENTIAL, SQL, 10)
    assert calls == [(urlsplit(ENTRY.endpoint).hostname, SQL + " FORMAT JSON")]
    assert result.responding_node == (None if missing_header else NODES[0]["hostname"])
    assert result.rows == [{"_source_node": "own-1"}]


@pytest.mark.parametrize("validated_scope", [True, False])
def test_validation_binds_node_scope_to_execution(monkeypatch, validated_scope):
    service = build_service()
    sql = "SELECT name FROM system.tables"
    guard = service._data_source_adapter("tchouse-c").sql_guard
    monkeypatch.setattr(guard.catalog, "describe_table", lambda table, _credential: TableMeta(
        database="system", table="tables", columns=[ColumnMeta(name="name", type="String")],
    ) if table == "system.tables" else None)
    principal = dict(
        request_user_union_id=UNION_ID, request_user_open_id=OPEN_ID,
        request_lark_app_id=APP_ID, audit_context=HUMAN_AUDIT_CONTEXT, sql=sql,
    )
    plan = service.validate_sql_for_user(**principal, all_nodes=validated_scope)
    assert plan["status"] == Status.SUCCESS
    executed = []
    monkeypatch.setattr(service, "_execute_sql_for_user", lambda *_args, **kwargs: (
        executed.append(kwargs.get("all_nodes", False)) or {"status": Status.SUCCESS, "columns": []}
    ))
    changed = service.run_query_for_user(
        **principal, query_plan_id=plan["query_plan_id"], all_nodes=not validated_scope,
    )
    assert changed["issues"][0]["code"] == "query_plan_node_scope_mismatch"
    assert not executed
    result = service.run_query_for_user(
        **principal, query_plan_id=plan["query_plan_id"], all_nodes=validated_scope,
    )
    assert result["status"] == Status.SUCCESS
    assert executed == [validated_scope]

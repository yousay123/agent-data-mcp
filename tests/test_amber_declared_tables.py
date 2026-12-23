"""Signed declarations are checked before both CK preflight and execution."""
import sqlite3

import pytest
from fastapi.testclient import TestClient

from agent_data_mcp.config import Settings
from agent_data_mcp.db import sql_guard as guard_module
from agent_data_mcp.db.declared_tables import declaration_lookup
from agent_data_mcp.db.sql_parser import parse_one_sql
from agent_data_mcp.db.sql_guard import SqlGuard
from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.extensions.amber.api import AmberQueryRequest, amber_app, get_amber_runtime
from agent_data_mcp.models.contracts import CredentialRef, QueryResult, Status, TableMeta, UserContext
from agent_data_mcp.tools.service import DataMcpService
from tests.amber_helpers import sign_token
from tests.test_amber_api import build_runtime


@pytest.mark.parametrize(("sql", "declared", "expected"), [
    ("WITH t AS (SELECT * FROM t) SELECT * FROM t", (), ["synthetic.t"]),
    ("WITH 1 AS t SELECT * FROM t", (), ["synthetic.t"]),
    ("WITH t AS (SELECT * FROM Synthetic.Base) SELECT * FROM t", ("Synthetic.Base",), []),
    ("WITH t AS (SELECT * FROM Synthetic.Base), u AS (SELECT * FROM t) SELECT * FROM u",
     ("Synthetic.Base",), []),
    ("SELECT * FROM (WITH t AS (SELECT 1) SELECT * FROM t) JOIN t ON 1=1",
     (), ["synthetic.t"]),
    ("WITH T AS (SELECT 1) SELECT * FROM t", (), ["synthetic.t"]),
    ("WITH t AS (SELECT 1) SELECT * FROM (WITH t AS (SELECT * FROM t) SELECT * FROM t)",
     (), ["synthetic.t"]),
    ("WITH t AS (SELECT 1) SELECT * FROM Synthetic.t", (), ["Synthetic.t"]),
    ("SELECT * FROM Synthetic.A WHERE x IN Synthetic.B OR x GLOBAL IN C",
     ("Synthetic.A",), ["Synthetic.B", "synthetic.C"]),
    ("SELECT * FROM Synthetic.A WHERE x GLOBAL NOT IN Synthetic.B", ("Synthetic.A",), ["Synthetic.B"]),
    ("SELECT * FROM Synthetic.A WHERE x IN (Synthetic.B)", ("Synthetic.A",), ["Synthetic.B"]),
    ("SELECT notIn(x, Synthetic.B) FROM Synthetic.A", ("Synthetic.A",), ["Synthetic.B"]),
    ("SELECT globalIn(x, Synthetic.B) FROM Synthetic.A", ("Synthetic.A",), ["Synthetic.B"]),
    ("SELECT joinGet('Synthetic.Joined','v',1), dictGet('Synthetic.Dict','v',1)",
     (), ["Synthetic.Dict", "Synthetic.Joined"]),
    ("SELECT dictHas('Synthetic.Dict',1), dictGetOrDefault('Synthetic.Dict','v',1,0)",
     ("Synthetic.Dict",), []),
    ("SELECT joinGet('Joined','v',1)", (), ["synthetic.Joined"]),
    ("SELECT * FROM `Synthetic`.`MixedCase`", ("synthetic.mixedcase",), ["Synthetic.MixedCase"]),
    ("SELECT * FROM MixedCase", ("synthetic.MixedCase",), []),
    ("SELECT * FROM system.tables, information_schema.tables, INFORMATION_SCHEMA.TABLES", (), []),
    ("SELECT * FROM System.tables", (), ["System.tables"]),
    ("SELECT * FROM numbers(2)", (), []),
    ("SELECT 1", (), []),
    ("SELECT * FROM Synthetic.A WHERE x IN (1,2)", ("Synthetic.A",), []),
    ("SELECT * FROM Synthetic.A WHERE x IN (SELECT x FROM Synthetic.B)",
     ("Synthetic.A", "Synthetic.B"), []),
    ("SELECT * FROM Synthetic.A ARRAY JOIN arr", ("Synthetic.A",), []),
    ("SELECT * FROM (Synthetic.A JOIN Synthetic.B ON 1=1)", ("Synthetic.A",), ["Synthetic.B"]),
    ("SELECT * FROM Synthetic.A FINAL", ("Synthetic.A",), []),
    ("SHOW CREATE TABLE Synthetic.A", (), ["Synthetic.A"]),
    ("SHOW COLUMNS FROM A FROM Synthetic", ("Synthetic.A",), []),
    ("SHOW TABLES FROM Synthetic", (), []),
])
def test_exact_sql_table_declarations(sql, declared, expected):
    _, issue = declaration_lookup(parse_one_sql(sql), declared, "synthetic")
    if expected:
        assert issue is not None
        assert issue.code == "undeclared_table"
        assert "、".join(expected) in issue.message
        assert "requires" in issue.message
    else:
        assert issue is None


@pytest.mark.parametrize("sql", [
    "SELECT * FROM currentDatabase().A",
    "SELECT * FROM remote('example.invalid','Synthetic','A')",
    "SELECT 1 WHERE 1 IN remote('example.invalid','Synthetic','A')",
    "SELECT 1 WHERE 1 IN (remote('example.invalid','Synthetic','A'))",
    "SELECT 1 WHERE 1 IN ((remote('example.invalid','Synthetic','A')))",
    "SELECT dictGet(concat('Synthetic.', 'Dict'),'v',1)",
    "SELECT dictGet('Dict','v',1)",
])
def test_unprovable_source_fails_closed(sql):
    _, issue = declaration_lookup(parse_one_sql(sql), (), "synthetic")
    assert issue is not None and issue.code == "undeclared_table"
    assert "无法确认" in issue.message


def _runtime_with_real_guard(tmp_path, monkeypatch, *, execution_database="synthetic"):
    runtime, _, key, kid = build_runtime(tmp_path)
    settings = Settings(METADATA_PROVIDER="tchouse_c", REQUIRE_PARTITION_FILTER=False)
    container = build_container(settings)
    probes, runs, resolutions = [], [], []

    def resolve(user, datasource):
        resolutions.append(datasource)
        database = "synthetic" if len(resolutions) == 1 else execution_database
        return CredentialRef(
            user_union_id=user.union_id, tchouse_account="synthetic_account",
            jdbc_url=f"jdbc:clickhouse://example.invalid:8123/{database};user=synthetic;password=placeholder",
            password_secret_ref="secret://synthetic",
        )

    def probe(**kwargs):
        probes.append(kwargs["sql"])
        return {}

    def run(**kwargs):
        runs.append(kwargs["sql"])
        return QueryResult(status=Status.SUCCESS, query_id="synthetic_query", sql=kwargs["sql"])

    monkeypatch.setattr(container.credentials, "resolve", resolve)
    monkeypatch.setattr(guard_module, "execute_clickhouse_json", probe)
    monkeypatch.setattr(container.executor, "run", run)
    runtime.service = DataMcpService(container)
    return runtime, key, kid, probes, runs


@pytest.mark.parametrize(("requires", "success"), [
    (None, True),  # no claim: legacy query is unchanged
    ([], False),
    (["synthetic.A"], True),
    (["synthetic.a"], False),
])
def test_signed_declaration_enforces_before_preflight(tmp_path, monkeypatch, requires, success):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    overrides = {} if requires is None else {"requires": requires}
    token = sign_token(key, kid, overrides=overrides)
    sql = "SELECT * FROM A"
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql=sql))
    if success:
        assert result["status"] == Status.SUCCESS
        assert len(probes) == 2 and len(runs) == 1
    else:
        assert result["status"] == Status.VALIDATION_ERROR
        assert result["issues"][0]["code"] == "undeclared_table"
        assert "synthetic.A" in result["issues"][0]["message"]
        assert not probes and not runs
    with sqlite3.connect(runtime.state.database) as connection:
        row = connection.execute("SELECT status,error_code FROM amber_sql_audit").fetchone()
    assert row == (("success", None) if success else ("validation_error", "undeclared_table"))


def test_execution_rechecks_default_database_after_plan_issue(tmp_path, monkeypatch):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(
        tmp_path, monkeypatch, execution_database="other_synthetic",
    )
    token = sign_token(key, kid, overrides={"requires": ["synthetic.A"]})
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql="SELECT * FROM A"))
    assert result["status"] == Status.VALIDATION_ERROR
    assert "other_synthetic.A" in result["issues"][0]["message"]
    assert len(probes) == 1 and not runs


@pytest.mark.parametrize("claim", [None, "synthetic.A", {}, [1], [True], ["x"] * 101, ["x" * 201]])
def test_invalid_requires_claim_is_401(tmp_path, claim):
    runtime, service, key, kid = build_runtime(tmp_path)
    token = sign_token(key, kid, overrides={"requires": claim})
    amber_app.dependency_overrides[get_amber_runtime] = lambda: runtime
    try:
        response = TestClient(amber_app).post(
            "/amber/query", headers={"Authorization": f"Amber {token}"}, json={"sql": "SELECT 1"},
        )
    finally:
        amber_app.dependency_overrides.clear()
    assert response.status_code == 401
    assert response.json()["detail"] == "invalid_claim_requires"
    assert not service.calls


@pytest.mark.parametrize("claim", [["A"], ["Synthetic..A"], ["Synthetic.A*"], [""], ["Synthetic. A"]])
def test_invalid_declaration_format_is_audited_200(tmp_path, claim):
    runtime, service, key, kid = build_runtime(tmp_path)
    token = sign_token(key, kid, overrides={"requires": claim})
    amber_app.dependency_overrides[get_amber_runtime] = lambda: runtime
    try:
        response = TestClient(amber_app).post(
            "/amber/query", headers={"Authorization": f"Amber {token}"}, json={"sql": "SELECT 1"},
        )
    finally:
        amber_app.dependency_overrides.clear()
    assert response.status_code == 200
    assert response.json()["status"] == "validation_error"
    assert response.json()["issues"][0]["code"] == "invalid_declared_table"
    assert not service.calls
    with sqlite3.connect(runtime.state.database) as connection:
        assert connection.execute("SELECT status,error_code FROM amber_sql_audit").fetchone() == (
            "validation_error", "invalid_declared_table",
        )


def test_requires_does_not_cross_datasources(tmp_path):
    runtime, service, key, kid = build_runtime(tmp_path)
    token = sign_token(key, kid, overrides={"requires": ["synthetic.A"]})
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql="SELECT * FROM synthetic.A", datasource="dlc"))
    assert result["issues"][0]["code"] == "undeclared_table"
    assert not service.calls


@pytest.mark.parametrize(("sql", "requires", "missing"), [
    ("WITH t AS (SELECT * FROM t) SELECT * FROM t", [], ["synthetic.t"]),
    ("WITH 1 AS t SELECT * FROM t", [], ["synthetic.t"]),
    ("SELECT * FROM Synthetic.A WHERE x IN Synthetic.B OR x GLOBAL IN C", ["Synthetic.A"],
     ["Synthetic.B", "synthetic.C"]),
    ("SELECT joinGet('Synthetic.Joined','v',1), dictGet('Synthetic.Dict','v',1)", [],
     ["Synthetic.Dict", "Synthetic.Joined"]),
])
def test_http_rejects_every_undeclared_reference_before_ck(tmp_path, monkeypatch, sql, requires, missing):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    token = sign_token(key, kid, overrides={"requires": requires})
    amber_app.dependency_overrides[get_amber_runtime] = lambda: runtime
    try:
        response = TestClient(amber_app).post(
            "/amber/query", headers={"Authorization": f"Amber {token}"}, json={"sql": sql},
        )
    finally:
        amber_app.dependency_overrides.clear()
    assert response.status_code == 200
    result = response.json()
    assert result["status"] == "validation_error"
    assert result["issues"][0]["code"] == "undeclared_table"
    assert "、".join(missing) in result["issues"][0]["message"]
    assert not probes and not runs


def test_empty_signed_declaration_can_query_no_tables(tmp_path, monkeypatch):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    token = sign_token(key, kid, overrides={"requires": []})
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql="SELECT 1"))
    assert result["status"] == Status.SUCCESS
    assert len(probes) == 2 and len(runs) == 1


def test_declared_case_sensitive_table_preserves_partition_policy():
    guard = SqlGuard(
        settings=Settings(REQUIRE_PARTITION_FILTER=True),
        catalog=MemoryMetadataCatalog([
            TableMeta(database="synthetic", table="MixedCase", partition_fields=["event_day"]),
        ]),
    )
    user = UserContext(union_id="on_synthetic_user")
    credential = CredentialRef(
        user_union_id=user.union_id, tchouse_account="synthetic_account",
        jdbc_url="jdbc:clickhouse://example.invalid:8123/synthetic;user=synthetic;password=placeholder",
        password_secret_ref="secret://synthetic",
    )
    declared = ("synthetic.MixedCase",)
    result = guard.validate(user, "SELECT * FROM MixedCase WHERE event_day=1",
                            credential=credential, declared_tables=declared)
    assert result.status == Status.SUCCESS
    result = guard.validate(user, "SELECT * FROM MixedCase",
                            credential=credential, declared_tables=declared)
    assert any(issue.code == "missing_partition_filter" for issue in result.issues)


@pytest.mark.parametrize(("sql", "legacy_code"), [
    ("SELECT dictGet(concat('Synthetic.', 'Dict'),'v',1)", None),
    ("SELECT dictGet('Dict','v',1)", None),
    ("SELECT * FROM currentDatabase().A", None),
    ("SELECT 1 WHERE 1 IN (remote('example.invalid','Synthetic','A'))", None),
    ("SELECT * FROM remote('example.invalid','Synthetic','A')", "unsupported_table_function"),
])
def test_legacy_claim_keeps_existing_guard_path(tmp_path, monkeypatch, sql, legacy_code):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    legacy = sign_token(key, kid, overrides={"jti": "synthetic-legacy"})
    declared = sign_token(key, kid, overrides={"jti": "synthetic-declared", "requires": []})
    amber_app.dependency_overrides[get_amber_runtime] = lambda: runtime
    try:
        client = TestClient(amber_app)
        # Neither query can touch a real CK server; probe and executor are fakes.
        old_response = client.post(
            "/amber/query", headers={"Authorization": f"Amber {legacy}"}, json={"sql": sql},
        )
        assert old_response.status_code == 200
        old = old_response.json()
        if legacy_code is None:
            assert old["status"] == "success"
            assert len(probes) == 2 and len(runs) == 1
        else:
            assert old["status"] == "validation_error"
            assert old["issues"][0]["code"] == legacy_code
            assert not probes and not runs
        before = (list(probes), list(runs))

        new_response = client.post(
            "/amber/query", headers={"Authorization": f"Amber {declared}"}, json={"sql": sql},
        )
        assert new_response.status_code == 200
        assert new_response.json()["issues"][0]["code"] == "undeclared_table"
        assert (probes, runs) == before
    finally:
        amber_app.dependency_overrides.clear()

    with sqlite3.connect(runtime.state.database) as connection:
        assert connection.execute(
            "SELECT status, error_code, count(*) FROM amber_sql_audit GROUP BY status,error_code"
        ).fetchall() == sorted([
            ("success" if legacy_code is None else "validation_error", legacy_code, 1),
            ("validation_error", "undeclared_table", 1),
        ])


@pytest.mark.parametrize("sql", [
    "SELECT * FROM Synthetic.A WHERE ds IN (toDate('2020-01-01'))",
    "SELECT * FROM Synthetic.A WHERE ds IN (toDate('2020-01-01'),toDate('2020-01-02'))",
    "SELECT * FROM Synthetic.A WHERE x IN (lower('SYNTHETIC'))",
    "SELECT * FROM Synthetic.A WHERE x IN (toUInt64(5))",
    "SELECT * FROM Synthetic.A WHERE x IN CAST(1 AS UInt64)",
    "SELECT * FROM Synthetic.A WHERE x IN (1+1)",
    "SELECT notIn(x,lower('SYNTHETIC')) FROM Synthetic.A",
    "WITH ['x','y'] AS ids SELECT * FROM Synthetic.A WHERE x IN ids",
    "WITH ['x'] AS xs, xs AS ids SELECT * FROM Synthetic.A WHERE x GLOBAL IN ids",
    "WITH (SELECT x FROM Synthetic.A) AS ids SELECT 1 IN ids",
])
def test_declared_query_with_scalar_in_reaches_ck(tmp_path, monkeypatch, sql):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    token = sign_token(key, kid, overrides={"requires": ["Synthetic.A"]})
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql=sql))
    assert result["status"] == Status.SUCCESS, result
    assert len(probes) == 2 and len(runs) == 1


@pytest.mark.parametrize(("sql", "expected_tables"), [
    ("WITH ['x'] AS ids SELECT * FROM ids", ["synthetic.ids"]),
    ("WITH Synthetic.B AS ids SELECT * FROM Synthetic.A WHERE x IN ids", ["Synthetic.A", "Synthetic.B"]),
    ("WITH ['x'] AS ids SELECT * FROM Synthetic.A WHERE x IN Synthetic.ids", ["Synthetic.A", "Synthetic.ids"]),
    ("WITH Synthetic.B AS ids SELECT * FROM (WITH ['x'] AS ids SELECT 1 IN ids)", []),
    ("SELECT * FROM (WITH ['x'] AS ids SELECT 1 IN ids) WHERE 1 IN ids", ["synthetic.ids"]),
])
def test_scalar_alias_scope_does_not_hide_actual_tables(sql, expected_tables):
    tables, issue = declaration_lookup(parse_one_sql(sql), (), "synthetic")
    assert tables == expected_tables
    assert bool(issue) == bool(expected_tables)


@pytest.mark.parametrize(("source", "label"), [
    ("remote('SYNTHETIC_ARG','Synthetic','A')", "remote()"),
    ("cluster('SYNTHETIC_ARG','Synthetic','A')", "cluster()"),
    ("merge('Synthetic','SYNTHETIC_ARG')", "merge()"),
    ("url('SYNTHETIC_ARG')", "url()"),
    ("s3('SYNTHETIC_ARG')", "s3()"),
    ("mysql('SYNTHETIC_ARG','Synthetic','A')", "mysql()"),
    ("viewIfPermitted('SYNTHETIC_ARG')", "viewIfPermitted()"),
    ("viewExplain('SYNTHETIC_ARG')", "viewExplain()"),
    ("timeSeriesMetrics('SYNTHETIC_ARG')", "timeSeriesMetrics()"),
    ("Synthetic.v(p=1)", "Synthetic.v()"),
    ("v(p=1)", "v()"),
])
def test_table_function_rhs_rejected_without_echoing_arguments(source, label):
    sql = f"SELECT 1 IN ({source})"
    _, issue = declaration_lookup(parse_one_sql(sql), (), "synthetic")
    assert issue is not None and issue.code == "undeclared_table"
    assert label in issue.message
    assert "SYNTHETIC_ARG" not in issue.message
    assert "requires" not in issue.message


@pytest.mark.parametrize("sql", [
    "SELECT * FROM dictionary('Synthetic.K')",
    "SELECT * FROM `dictionary`('Synthetic.K')",
    "SELECT * FROM Synthetic.dictionary('Synthetic.K')",
])
def test_dictionary_table_function_cannot_be_authorized_as_fake_table(tmp_path, monkeypatch, sql):
    runtime, key, kid, probes, runs = _runtime_with_real_guard(tmp_path, monkeypatch)
    token = sign_token(key, kid, overrides={"requires": ["synthetic.dictionary", "Synthetic.dictionary"]})
    result = runtime.execute(f"Amber {token}", AmberQueryRequest(sql=sql))
    assert result["status"] == Status.VALIDATION_ERROR
    assert result["issues"][0]["code"] == "undeclared_table"
    assert "dictionary()" in result["issues"][0]["message"]
    assert "requires" not in result["issues"][0]["message"]
    assert not probes and not runs


def test_missing_and_unresolved_sources_are_reported_separately():
    sql = "SELECT dictGet(concat('Synthetic.', 'Hidden'),'v',1) FROM Synthetic.A"
    _, issue = declaration_lookup(parse_one_sql(sql), (), "synthetic")
    assert issue is not None
    assert "Synthetic.A" in issue.message
    assert "dictGet()" in issue.message
    assert "requires" in issue.message
    _, unresolved_only = declaration_lookup(parse_one_sql(sql), ("Synthetic.A",), "synthetic")
    assert unresolved_only is not None
    assert "dictGet()" in unresolved_only.message
    assert "requires" not in unresolved_only.message
    assert "Hidden" not in unresolved_only.message

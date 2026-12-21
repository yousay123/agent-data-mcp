import json
from copy import deepcopy
from pathlib import Path

from sqlglot import exp

import pytest

from agent_data_mcp.db.permission_metadata import (
    PermissionMappingConfigurationError,
    classify_configured_permission_mapping,
    load_permission_mapping_policies,
)
from agent_data_mcp.db.sql_parser import parse_one_sql
from agent_data_mcp.tools.service import audit_logger
from tests.fixtures.permission_mapping_service import ACTOR, CONFIG, LOOKUP_SQL, TABLE, build_service, write_config


@pytest.fixture
def policies(tmp_path):
    return load_permission_mapping_policies(write_config(tmp_path / "mapping.json"))


def test_mapping_config_is_private_and_supports_multiple_tables(tmp_path):
    path = write_config(tmp_path / "mapping.json")
    policies = load_permission_mapping_policies(path)
    assert set(policies) == {entry["table"] for entry in CONFIG["tables"]}
    assert policies[TABLE].max_keys == 2 and policies[TABLE].latest_partition
    assert policies["sample_directory.sample_static"].max_keys == 200
    assert load_permission_mapping_policies(None) == {}
    path.chmod(0o644)
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(path)
    path.chmod(0o600)
    hardlink = tmp_path / "hardlink.json"
    hardlink.hardlink_to(path)
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(path)
    hardlink.unlink()
    link = tmp_path / "link.json"
    link.symlink_to(path)
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(link)
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(tmp_path / "missing.json")
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(Path("mapping.json"))
    duplicate = tmp_path / "duplicate.json"
    duplicate.write_text('{"tables":[],"tables":[]}')
    duplicate.chmod(0o600)
    with pytest.raises(PermissionMappingConfigurationError, match="^permission_mapping_config_invalid$"):
        load_permission_mapping_policies(duplicate)
    duplicate.write_text(" " * 65537)
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(duplicate)


@pytest.mark.parametrize("patch", [
    {"table": "invalid"}, {"table": "sample_directory.sample_links;SELECT"}, {"table": "system.users"},
    {"key_column": "lookup key"}, {"return_columns": ["*"]}, {"return_columns": []},
    {"return_columns": ["mapped_label", "mapped_label"]}, {"return_columns": ["mapped_label\n"]},
    {"max_keys": 0}, {"max_keys": 201}, {"max_keys": True}, {"max_keys": "2"},
    {"latest_partition": "true"}, {"partition_column": None}, {"latest_partition": False},
    {"unknown_option": True},
])
def test_invalid_mapping_config_rejects_entire_file(tmp_path, patch):
    config = deepcopy(CONFIG)
    config["tables"][0].update(patch)
    with pytest.raises(PermissionMappingConfigurationError, match="^permission_mapping_config_invalid$"):
        load_permission_mapping_policies(write_config(tmp_path / "mapping.json", config))


@pytest.mark.parametrize("key", ["table", "key_column", "return_columns", "latest_partition", "partition_column"])
def test_missing_required_mapping_config_field(tmp_path, key):
    config = deepcopy(CONFIG)
    del config["tables"][0][key]
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(write_config(tmp_path / "mapping.json", config))


def test_default_key_count_boundary(policies):
    prefix = "SELECT mapped_label FROM sample_directory.sample_static WHERE lookup_key IN "
    for count in (200, 201):
        result = classify_configured_permission_mapping(prefix + "(" + ",".join(str(i) for i in range(count)) + ")", 65536, policies)
        assert (result is not None) == (count == 200)


def test_duplicate_table_is_rejected(tmp_path):
    config = deepcopy(CONFIG)
    config["tables"].append(config["tables"][0])
    with pytest.raises(PermissionMappingConfigurationError):
        load_permission_mapping_policies(write_config(tmp_path / "mapping.json", config))


def test_only_expected_latest_partition_and_columns_are_generated(policies):
    classified = classify_configured_permission_mapping(LOOKUP_SQL, 65536, policies)
    assert classified is not None
    actual = parse_one_sql(classified.sql)
    condition = actual.args["where"].this
    assert isinstance(condition, exp.And)
    assert isinstance(condition.this, exp.In) and condition.this.this.name == "lookup_key"
    assert isinstance(condition.expression, exp.EQ) and condition.expression.this.name == "snapshot_slot"
    latest = condition.expression.expression.this
    assert latest.expressions[0].name.lower() == "max"
    assert [f"{table.db}.{table.name}" for table in actual.find_all(exp.Table)] == [TABLE, TABLE]
    assert classified.columns == ("lookup_key", "mapped_label") and classified.key_count == 2
    assert classified.latest_partition
    static = classify_configured_permission_mapping("SELECT mapped_label FROM sample_directory.sample_static WHERE lookup_key IN (1)", 65536, policies)
    assert static is not None and "MAX(" not in static.sql
    assert classify_configured_permission_mapping(LOOKUP_SQL, 10, policies) is None
    assert classify_configured_permission_mapping(LOOKUP_SQL, 65536, {}) is None


@pytest.mark.parametrize("sql", [
    f"SELECT * FROM {TABLE} WHERE lookup_key IN ('x')",
    f"SELECT extra_value FROM {TABLE} WHERE lookup_key IN ('x')",
    f"SELECT mapped_label AS extra_value FROM {TABLE} WHERE lookup_key IN ('x')",
    f"SELECT mapped_label, mapped_label FROM {TABLE} WHERE lookup_key IN ('x')",
    f"SELECT count(mapped_label) FROM {TABLE} WHERE lookup_key IN ('x')",
    f"SELECT mapped_label FROM {TABLE}",
    f"SELECT mapped_label FROM {TABLE} WHERE mapped_label IN ('x')",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key = 'x'",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key LIKE 'x%'",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key > 'x'",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x','y','z')",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') OR lookup_key IN ('y')",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') AND snapshot_slot=1",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN (SELECT lookup_key FROM {TABLE})",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN (concat('x','y'))",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN (NULL)",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN (1.5)",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key NOT IN ('x')",
    f"SELECT mapped_label FROM {TABLE} AS alias WHERE lookup_key IN ('x')",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') LIMIT 1",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') ORDER BY mapped_label",
    f"SELECT mapped_label FROM {TABLE} JOIN {TABLE} x ON 1=1 WHERE lookup_key IN ('x')",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') UNION ALL SELECT mapped_label FROM {TABLE}",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x'); SELECT 1",
    f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('x') SETTINGS max_threads=2",
    "SELECT mapped_label FROM sample_links WHERE lookup_key IN ('x')",
    "SELECT mapped_label FROM sample_directory.other_links WHERE lookup_key IN ('x')",
])
def test_mapping_rejects_every_other_query_shape(policies, sql):
    assert classify_configured_permission_mapping(sql, 65536, policies) is None


COMMON = {"request_user_union_id": ACTOR, "request_user_open_id": "ou_sample_actor",
          "request_lark_app_id": "cli_sample", "audit_context": {"sender_type": "user", "session_id": "sample_session"}}


def plan(service, sql=LOOKUP_SQL):
    result = service.validate_sql_for_user(**COMMON, sql=sql)
    assert result["status"] == "success", result
    return result["query_plan_id"]


def test_mapping_uses_real_plan_credential_latest_partition_and_audit(tmp_path, monkeypatch):
    service, executor = build_service(tmp_path)
    events = []
    monkeypatch.setattr(audit_logger, "emit", lambda event: events.append(event))
    query_plan_id = plan(service)
    result = service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=query_plan_id, permission_metadata_only=True)
    assert result["status"] == "success" and result["permission_metadata_kind"] == "configured_mapping"
    assert result["permission_metadata_table"] == TABLE
    # Only the row in the global latest partition is returned; the key with an
    # older record never falls back to its own latest partition.
    assert result["rows"] == [{"lookup_key": "sample_key_0", "mapped_label": "sample_label_0_2"}]
    assert set(result) <= {"status", "datasource", "query_id", "columns", "rows", "row_count", "truncated", "truncation_uncertain", "user_limit_reached", "effective_limit", "permission_metadata_kind", "permission_metadata_table"}
    assert executor.calls[0][:2] == (ACTOR, "sample_reader")
    assert "MAX" in executor.calls[0][2]
    record = next(event for event in events if event.event_type == "query_plan_execution")
    assert record.union_id == ACTOR and record.lark_app_id == "cli_sample"
    assert record.detail["permission_metadata_kind"] == "configured_mapping"
    assert record.detail["permission_metadata_key_count"] == 2
    assert record.detail["permission_metadata_table"] == TABLE
    assert "sample_key_0" not in json.dumps(record.detail)
    old_only = f"SELECT mapped_label FROM {TABLE} WHERE lookup_key IN ('sample_key_1')"
    assert service.run_query_for_user(**COMMON, sql=old_only, query_plan_id=plan(service, old_only), permission_metadata_only=True)["rows"] == []
    # Ordinary (single/non-protected) execution retains the original query semantics.
    normal = service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan(service))
    assert len(normal["rows"]) == 3 and "permission_metadata_kind" not in normal
    assert "MAX" not in executor.calls[-1][2]


def test_disabled_invalid_or_revoked_mapping_never_consumes_plan(tmp_path, monkeypatch):
    service, executor = build_service(tmp_path)
    events = []
    monkeypatch.setattr(audit_logger, "emit", lambda event: events.append(event))
    plan_id = plan(service)
    path = tmp_path / "mapping.json"
    path.chmod(0o644)
    denied = service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan_id, permission_metadata_only=True)
    assert denied["error_code"] == "isolated_delivery_required" and "rows" not in denied
    assert not executor.calls
    assert events[-1].detail["permission_mapping_config_invalid"] is True
    path.chmod(0o600)
    write_config(path, {"tables": []})
    assert service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan_id, permission_metadata_only=True)["error_code"] == "isolated_delivery_required"
    assert not executor.calls
    write_config(path)
    foreign = {**COMMON, "audit_context": {"sender_type": "bot", "session_id": "sample_session"}}
    assert service.run_query_for_user(**foreign, sql=LOOKUP_SQL, query_plan_id=plan_id, permission_metadata_only=True)["status"] != "success"
    assert not executor.calls
    result = service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan_id, permission_metadata_only=True)
    assert result["status"] == "success"
    disabled, disabled_executor = build_service(tmp_path, with_config=False)
    assert disabled.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan(disabled), permission_metadata_only=True)["error_code"] == "isolated_delivery_required"
    assert not disabled_executor.calls


def test_out_of_scope_executor_columns_are_not_returned(tmp_path, monkeypatch):
    service, executor = build_service(tmp_path)
    actual = executor.run
    def unexpected(*args, **kwargs):
        result = actual(*args, **kwargs)
        result.rows[0]["extra_value"] = "SYNTHETIC_UNAPPROVED"
        return result
    monkeypatch.setattr(executor, "run", unexpected)
    result = service.run_query_for_user(**COMMON, sql=LOOKUP_SQL, query_plan_id=plan(service), permission_metadata_only=True)
    assert result["error_code"] == "permission_metadata_receipt_invalid"
    assert "rows" not in result and "SYNTHETIC_UNAPPROVED" not in json.dumps(result)

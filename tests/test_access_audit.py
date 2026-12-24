from __future__ import annotations

import json
import hashlib
import re
from copy import deepcopy
from dataclasses import replace
from typing import Any

import pytest

from agent_data_mcp.access_audit import (
    SUPPORTED_SCHEMA_COLUMNS,
    AccessInspectionAuditor,
    _inspection_result,
)
from agent_data_mcp.access_audit_cluster import AuditCluster
from agent_data_mcp.config import Settings
from agent_data_mcp.db.query_executor import ClickHouseJdbcTarget
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.models.contracts import CredentialRef
from agent_data_mcp.tools import service as service_module
from agent_data_mcp.tools.service import DataMcpService

TARGET = ClickHouseJdbcTarget(
    endpoint="http://ck-a:8123/",
    database="default",
    user="audit_reader",
    password="secret",
)


def _schema_rows() -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    for full_name, fields in sorted(SUPPORTED_SCHEMA_COLUMNS.items()):
        database, table = full_name.split(".")
        rows.extend(
            {"database": database, "table": table, "name": field, "type": "String"}
            for field in fields
        )
    return rows


def _base_rows() -> dict[str, list[dict[str, Any]]]:
    return {
        "users": [
            {
                "name": "reader",
                "default_roles_all": 1,
                "default_roles_list": [],
                "default_roles_except": [],
            }
        ],
        "grants": [
            {
                "user_name": None,
                "role_name": "role_reader",
                "access_type": "SELECT",
                "database": "demo",
                "table": "orders",
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        ],
        "role_grants": [
            {
                "user_name": "reader",
                "role_name": None,
                "granted_role_name": "role_reader",
                "granted_role_id": "node-local-uuid",
                "granted_role_is_default": 1,
                "with_admin_option": 0,
            }
        ],
        "tables": [
            {
                "database": "demo",
                "name": "orders",
                "engine": "Distributed",
                "engine_full": "Distributed('default_cluster', 'demo', 'orders_local', rand())",
            },
            {
                "database": "demo",
                "name": "orders_local",
                "engine": "ReplicatedMergeTree",
                "engine_full": "ReplicatedMergeTree('/path', '{replica}') ORDER BY id",
            },
        ],
    }


def _fetch_factory(per_node, *, fail_node=None, seen_query_settings=None):
    def fetch(target, sql, query_id, timeout_seconds, query_settings=None):
        if seen_query_settings is not None:
            seen_query_settings.append(dict(query_settings or {}))
        node = "node-a"
        if node == fail_node:
            raise TimeoutError("injected node timeout")
        if "version()" in sql:
            return {"data": [{"version": "23.8.9.1"}]}
        if "system.columns" in sql and "table = 'tables'" in sql:
            return {
                "data": [
                    {"database": "system", "table": "tables", "name": name, "type": "String"}
                    for name in ("database", "name", "engine", "engine_full")
                ]
            }
        if "system.columns" in sql:
            return {"data": _schema_rows()}
        if "system.clusters" in sql:
            return {"data": [{"host_name": "ck-a"}, {"host_name": "ck-b"}]}
        if "system.role_grants" in sql:
            return {"data": per_node[node]["role_grants"]}
        if "system.grants" in sql:
            return {"data": per_node[node]["grants"]}
        if "system.users" in sql:
            return {"data": per_node[node]["users"]}
        if "system.tables" in sql:
            rows = per_node[node]["tables"]
            if "engine = 'Distributed'" in sql:
                rows = [row for row in rows if row["engine"] == "Distributed"]
            if "(database, name) IN (" in sql:
                pairs = set(re.findall(r"\('([^']+)', '([^']+)'\)", sql))
                rows = [row for row in rows if (row["database"], row["name"]) in pairs]
            return {"data": rows}
        raise AssertionError(sql)

    return fetch


def _auditor(
    per_node, *, fail_node=None, settings=None, seen_query_settings=None
) -> AccessInspectionAuditor:
    return AccessInspectionAuditor(
        settings or Settings(),
        TARGET,
        fetch=_fetch_factory(
            per_node,
            fail_node=fail_node,
            seen_query_settings=seen_query_settings,
        ),
    )


def test_subjects_by_table_scans_all_scopes_and_nested_roles() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["users"].extend(
            [
                {
                    "name": "db_reader",
                    "default_roles_all": 1,
                    "default_roles_list": [],
                    "default_roles_except": [],
                },
                {
                    "name": "global_reader",
                    "default_roles_all": 0,
                    "default_roles_list": [],
                    "default_roles_except": [],
                },
            ]
        )
        snapshot["grants"].extend(
            [
                {
                    "user_name": "db_reader",
                    "role_name": None,
                    "access_type": "SELECT",
                    "database": "demo",
                    "table": None,
                    "column": None,
                    "is_partial_revoke": 0,
                    "grant_option": 0,
                },
                {
                    "user_name": "global_reader",
                    "role_name": None,
                    "access_type": "SELECT",
                    "database": None,
                    "table": None,
                    "column": None,
                    "is_partial_revoke": 0,
                    "grant_option": 0,
                },
                {
                    "user_name": None,
                    "role_name": "role_nested",
                    "access_type": "SELECT",
                    "database": "demo",
                    "table": "orders",
                    "column": None,
                    "is_partial_revoke": 0,
                    "grant_option": 0,
                },
            ]
        )
        snapshot["role_grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "granted_role_name": "role_nested",
                "granted_role_id": "local",
                "granted_role_is_default": 0,
                "with_admin_option": 0,
            }
        )

    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])

    assert result["verdict"] == "consistent"
    account_rows = {
        item["subject_name"]: item
        for item in result["results"]
        if item["subject_type"] == "account"
    }
    assert set(account_rows) == {"reader", "db_reader", "global_reader"}
    assert account_rows["reader"]["role_paths"] == ["role_reader", "role_reader -> role_nested"]
    assert account_rows["reader"]["active_by_default"] is True
    assert account_rows["global_reader"]["source_scopes"] == ["global"]


def test_subjects_by_table_treats_all_privilege_as_including_select() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["users"].append(
            {
                "name": "all_reader",
                "default_roles_all": 1,
                "default_roles_list": [],
                "default_roles_except": [],
            }
        )
        snapshot["grants"].append(
            {
                "user_name": "all_reader",
                "role_name": None,
                "access_type": "ALL",
                "database": None,
                "table": None,
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        )

    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])

    all_reader = next(
        item
        for item in result["results"]
        if item["subject_type"] == "account" and item["subject_name"] == "all_reader"
    )
    assert all_reader["has_access"] is True
    assert all_reader["source_scopes"] == ["global"]


def test_subjects_by_table_applies_table_and_column_revokes() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "access_type": "SELECT",
                "database": "demo",
                "table": "orders",
                "column": None,
                "is_partial_revoke": 1,
                "grant_option": 0,
            }
        )
    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])
    reader = next(item for item in result["results"] if item["subject_name"] == "reader")
    assert reader["permission_class"] == "revoked"

    for snapshot in rows.values():
        snapshot["grants"][-1]["column"] = "amount"
    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])
    reader = next(
        item
        for item in result["node_results"]["single_endpoint"]
        if item["subject_name"] == "reader"
    )
    assert result["verdict"] == "consistent"
    assert result["has_column_grants"] is True
    assert reader["permission_class"] == "partial_columns"
    assert reader["has_access"] is False
    assert reader["excluded_columns"] == ["amount"]


def test_subjects_by_table_distinguishes_default_role_state_and_role_subject() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["role_grants"][0]["granted_role_is_default"] = 0
        snapshot["role_grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "granted_role_name": "role_nested",
                "granted_role_id": "nested-role-uuid",
                "granted_role_is_default": 0,
                "with_admin_option": 0,
            }
        )
        snapshot["grants"].append(
            {
                "user_name": None,
                "role_name": "role_nested",
                "access_type": "SELECT",
                "database": "demo",
                "table": "orders",
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        )

    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])

    by_subject = {(item["subject_type"], item["subject_name"]): item for item in result["results"]}
    assert by_subject[("account", "reader")]["role_held"] is True
    assert by_subject[("account", "reader")]["active_by_default"] is False
    assert by_subject[("role", "role_reader")]["active_by_default"] is None


def test_resources_by_subject_includes_inheritance_and_classifies_base_local() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "access_type": "SELECT",
                "database": "demo",
                "table": "orders_local",
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        )

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "consistent"
    by_table = {item["table"]: item for item in result["results"] if item["record_type"] == "grant"}
    assert by_table["orders"]["resource_kind"] == "base"
    assert by_table["orders_local"]["resource_kind"] == "local"
    assert by_table["orders"]["source_subject_name"] == "role_reader"
    assert by_table["orders"]["role_path"] == ["role_reader"]
    assert result["system_tables_projection"] == ["database", "name", "engine", "engine_full"]


def test_resources_by_role_includes_direct_and_inherited_member_accounts() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["users"].append(
            {
                "name": "nested_reader",
                "default_roles_all": 1,
                "default_roles_list": [],
                "default_roles_except": [],
            }
        )
        snapshot["role_grants"].extend(
            [
                {
                    "user_name": "nested_reader",
                    "role_name": None,
                    "granted_role_name": "role_team",
                    "granted_role_id": "team-id",
                    "granted_role_is_default": 1,
                    "with_admin_option": 0,
                },
                {
                    "user_name": None,
                    "role_name": "role_team",
                    "granted_role_name": "role_reader",
                    "granted_role_id": "reader-id",
                    "granted_role_is_default": 0,
                    "with_admin_option": 0,
                },
            ]
        )

    result = _auditor(rows).resources_by_subject(
        target_accounts=[], target_roles=["role_reader"]
    )

    members = {
        item["member_account"]: item
        for item in result["results"]
        if item["record_type"] == "role_member"
    }
    assert members["reader"]["membership_type"] == "direct"
    assert members["reader"]["role_path"] == ["role_reader"]
    assert members["nested_reader"]["membership_type"] == "inherited"
    assert members["nested_reader"]["role_path"] == ["role_team", "role_reader"]


def test_resources_by_subject_classifies_visible_non_distributed_table_as_independent() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["tables"].append(
            {
                "database": "demo",
                "name": "sample_dimension",
                "engine": "MergeTree",
                "engine_full": "MergeTree ORDER BY entity_id",
            }
        )
        snapshot["grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "access_type": "SELECT",
                "database": "demo",
                "table": "sample_dimension",
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        )

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "consistent"
    dimension_grant = next(
        item
        for item in result["results"]
        if item["record_type"] == "grant" and item["table"] == "sample_dimension"
    )
    assert dimension_grant["resource_kind"] == "independent"


def test_resources_by_subject_classifies_cross_database_distributed_target_as_local() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"][0]["database"] = "db_raw"
        snapshot["grants"][0]["table"] = "fact_t_local"
        snapshot["tables"] = [
            {
                "database": "db_mart",
                "name": "fact_t",
                "engine": "Distributed",
                "engine_full": ("Distributed('default_cluster', 'db_raw', 'fact_t_local', rand())"),
            },
            {
                "database": "db_raw",
                "name": "fact_t_local",
                "engine": "ReplicatedMergeTree",
                "engine_full": "ReplicatedMergeTree('/path', '{replica}') ORDER BY id",
            },
        ]

    base_fetch = _fetch_factory(rows)
    seen_global_mapping_query = False

    def fetch(target, sql, query_id, timeout_seconds, query_settings=None):
        nonlocal seen_global_mapping_query
        if "system.tables" in sql and "engine = 'Distributed'" in sql:
            seen_global_mapping_query = True
        return base_fetch(target, sql, query_id, timeout_seconds, query_settings)

    auditor = AccessInspectionAuditor(Settings(), TARGET, fetch)
    result = auditor.resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert seen_global_mapping_query is True
    assert result["verdict"] == "consistent"
    local_grant = next(
        item
        for item in result["results"]
        if item["record_type"] == "grant" and item["table"] == "fact_t_local"
    )
    assert local_grant["resource_kind"] == "local"


def test_resources_by_subject_distinguishes_missing_account_from_no_grants() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}

    result = _auditor(rows).resources_by_subject(
        target_accounts=["missing_account"], target_roles=[]
    )

    assert result["verdict"] == "consistent"
    assert result["results"] == [
        {
            "record_type": "subject_presence",
            "subject_type": "account",
            "subject_name": "missing_account",
            "subject_exists": False,
        }
    ]


def test_resources_by_subject_exposes_granted_column_without_engine_expression() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"][0]["column"] = "synthetic_field_a"

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    encoded = str(result)
    assert result["verdict"] == "consistent"
    assert result["has_column_grants"] is True
    effective = next(row for row in result["results"] if row["record_type"] == "effective_table_access")
    assert effective["permission_class"] == "partial_columns"
    assert effective["granted_columns"] == ["synthetic_field_a"]
    assert "Distributed(" not in encoded



@pytest.mark.parametrize("with_broad_grant", [False, True])
def test_both_directions_merge_explicit_and_inherited_column_grants(with_broad_grant):
    snapshot = _base_rows()
    role_grant = snapshot["grants"][0]
    snapshot["grants"] = [
        dict(role_grant, column=column) for column in ["synthetic_z", "synthetic_a", "synthetic_z"]
    ]
    if with_broad_grant:
        snapshot["grants"].append(dict(role_grant, user_name="reader", role_name=None))
    auditor = _auditor({"node-a": snapshot})
    readings = [auditor.subjects_by_table(target_tables=["demo.orders"]),
                auditor.resources_by_subject(target_accounts=["reader"], target_roles=["role_reader"])]
    for audit in readings:
        assert audit["status"] == "success" and audit["has_column_grants"] is True
        reader = next(row for row in audit["results"] if row["subject_name"] == "reader"
                      and "permission_class" in row)
        assert reader["permission_class"] == ("full_table" if with_broad_grant else "partial_columns")
        assert reader["has_access"] is with_broad_grant
        assert reader["granted_columns"] == ([] if with_broad_grant else ["synthetic_a", "synthetic_z"])
        assert reader["has_column_grants"] is True


def test_delegation_revoke_does_not_remove_read_access_and_other_paths_restore_columns():
    snapshot = _base_rows()
    grant = snapshot["grants"][0]
    grant["grant_option"] = 1
    snapshot["grants"].append(dict(grant, column="synthetic_a", is_partial_revoke=1))
    auditor = _auditor({"node-a": snapshot})

    def read_account():
        result = auditor.subjects_by_table(target_tables=["demo.orders"])
        return next(row for row in result["results"] if row["subject_name"] == "reader")

    assert read_account()["permission_class"] == "full_table"
    snapshot["grants"][-1]["grant_option"] = 0
    assert read_account()["excluded_columns"] == ["synthetic_a"]
    snapshot["grants"].append(dict(grant, user_name="reader", role_name=None,
                                   column="synthetic_a", grant_option=0))
    assert read_account()["permission_class"] == "full_table"


def test_bad_column_grant_fails_closed_with_correlation_and_scoped_subject():
    snapshot = _base_rows()
    snapshot["grants"][0].update(column="synthetic_a", is_partial_revoke=2)
    auditor = _auditor({"node-a": snapshot})
    for result in (
        auditor.subjects_by_table(target_tables=["demo.orders"]),
        auditor.resources_by_subject(target_accounts=["reader"], target_roles=[]),
    ):
        assert result["error_code"] == "access_inspection_incomplete"
        assert result["status"] == "error" and result["verdict"] == "inconclusive"
        assert result["audit_id"].startswith("access_audit_")
        assert result["results"] == []
        assert result["node_errors"] == [{
            "node": "single_endpoint", "reason": "unsupported_grant_shape", "subject_type": "account",
            "subject_name": "reader", "source_subject_type": "role", "source_subject_name": "role_reader",
            "database": "demo", "table": "orders",
        }]



def test_different_table_case_does_not_supply_another_tables_columns():
    snapshot = _base_rows()
    grant = snapshot["grants"][0]
    snapshot["grants"] = [dict(grant, column="synthetic_lower"),
                          dict(grant, table="Orders", column="synthetic_upper")]
    auditor = _auditor({"node-a": snapshot})
    result = auditor.subjects_by_table(target_tables=["demo.orders", "demo.Orders"])
    exact_columns = {row["target_table"]: row["granted_columns"]
                     for row in result["results"] if row["subject_name"] == "reader"}
    assert exact_columns == {"demo.orders": ["synthetic_lower"], "demo.Orders": ["synthetic_upper"]}

def test_distinct_column_lists_remain_cross_node_differences():
    variants = {}
    for node, column in (("synthetic_a", "synthetic_field_a"), ("synthetic_b", "synthetic_field_b")):
        snapshot = _base_rows()
        snapshot["grants"][0]["column"] = column
        observed = _auditor({"node-a": snapshot}).subjects_by_table(target_tables=["demo.orders"])
        variants[node] = observed["results"]
    compared = _inspection_result({}, mode="subjects_by_table", node_results=variants, max_rows=100)
    assert compared["verdict"] == "partial" and compared["has_column_grants"] is True
    assert compared["results"] == []
    assert {tuple(diff["item"]["granted_columns"]) for diff in compared["differences"]} == {
        ("synthetic_field_a",), ("synthetic_field_b",),
    }

def test_resources_by_subject_unparseable_distributed_mapping_is_inconclusive() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["tables"][0]["engine_full"] = (
            "Distributed('{cluster}', currentDatabase(), orders_local)"
        )

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "distributed_mapping_unresolved"}
    ]


def test_resources_by_subject_preserves_grant_for_missing_table_as_unclassified() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"][0]["table"] = "dropped_t"

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "resource_metadata_incomplete"
    stale_grant = next(
        item
        for item in result["node_results"]["single_endpoint"]
        if item["record_type"] == "grant" and item["table"] == "dropped_t"
    )
    assert stale_grant["resource_kind"] == "unclassified"
    assert result["inconclusive_subjects"] == [
        {"subject_type": "account", "subject_name": "reader"}
    ]
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "resource_metadata_incomplete"}
    ]


def test_resources_by_subject_identifies_only_subjects_with_unclassified_grants() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"][0]["table"] = "dropped_t"
        snapshot["users"].append(
            {
                "name": "stable_reader",
                "default_roles_all": 1,
                "default_roles_list": [],
                "default_roles_except": [],
            }
        )
        snapshot["grants"].append(
            {
                "user_name": "stable_reader",
                "role_name": None,
                "access_type": "SELECT",
                "database": "demo",
                "table": "orders",
                "column": None,
                "is_partial_revoke": 0,
                "grant_option": 0,
            }
        )

    result = _auditor(rows).resources_by_subject(
        target_accounts=["reader", "stable_reader"], target_roles=[]
    )

    assert result["verdict"] == "inconclusive"
    assert result["inconclusive_subjects"] == [
        {"subject_type": "account", "subject_name": "reader"}
    ]
    stable_grant = next(
        item
        for item in result["node_results"]["single_endpoint"]
        if item.get("subject_name") == "stable_reader" and item.get("record_type") == "grant"
    )
    assert stable_grant["resource_kind"] == "base"


def test_resources_by_subject_ignores_unparseable_unreferenced_table_mapping() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["tables"].append(
            {
                "database": "demo",
                "name": "unreferenced_view",
                "engine": "Distributed",
                "engine_full": "Distributed('{cluster}', currentDatabase(), unreferenced_local)",
            }
        )

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "consistent"
    order_grant = next(
        item
        for item in result["results"]
        if item["record_type"] == "grant" and item["table"] == "orders"
    )
    assert order_grant["resource_kind"] == "base"


@pytest.mark.parametrize("database", [r"bad\database", "bad'database"])
def test_resources_by_subject_rejects_non_identifier_database_metadata(database: str) -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["grants"][0]["database"] = database

    result = _auditor(rows).resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "access_inspection_metadata_incomplete"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "invalid_metadata_identifier"}
    ]


def test_system_tables_projection_shape_drift_is_inconclusive() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    base_fetch = _fetch_factory(rows)

    def fetch(target, sql, query_id, timeout_seconds, query_settings=None):
        payload = base_fetch(target, sql, query_id, timeout_seconds, query_settings)
        if "table = 'tables'" in sql:
            payload["data"] = payload["data"][:-1]
        return payload

    auditor = AccessInspectionAuditor(Settings(), TARGET, fetch)
    result = auditor.resources_by_subject(target_accounts=["reader"], target_roles=[])

    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "unsupported_schema:system.tables_projection"}
    ]


def test_role_cycle_is_bounded_and_does_not_duplicate_root_role() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["role_grants"].extend(
            [
                {
                    "user_name": None,
                    "role_name": "role_reader",
                    "granted_role_name": "role_nested",
                    "granted_role_id": "a",
                    "granted_role_is_default": 0,
                    "with_admin_option": 0,
                },
                {
                    "user_name": None,
                    "role_name": "role_nested",
                    "granted_role_name": "role_reader",
                    "granted_role_id": "b",
                    "granted_role_is_default": 0,
                    "with_admin_option": 0,
                },
            ]
        )

    result = _auditor(rows).resources_by_subject(target_accounts=[], target_roles=["role_reader"])

    assert result["verdict"] == "consistent"
    assert all(
        item["role_path"] != ["role_nested", "role_reader"]
        for item in result["results"]
        if item["record_type"] == "grant"
    )


def test_role_closure_overflow_is_inconclusive(monkeypatch: pytest.MonkeyPatch) -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    for snapshot in rows.values():
        snapshot["role_grants"].append(
            {
                "user_name": None,
                "role_name": "role_reader",
                "granted_role_name": "role_nested",
                "granted_role_id": "nested",
                "granted_role_is_default": 0,
                "with_admin_option": 0,
            }
        )
    monkeypatch.setattr("agent_data_mcp.access_audit._ROLE_PATH_LIMIT", 1)

    result = _auditor(rows).subjects_by_table(target_tables=["demo.orders"])

    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "access_inspection_incomplete"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "role_closure_overflow"}
    ]


def test_inspection_rejects_unbounded_or_ambiguous_scope() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    auditor = _auditor(rows)
    with pytest.raises(ValueError):
        auditor.subjects_by_table(target_tables=[])
    with pytest.raises(ValueError, match="invalid target table"):
        auditor.subjects_by_table(target_tables=["*.*"])
    with pytest.raises(ValueError):
        auditor.resources_by_subject(target_accounts=[], target_roles=[])


def test_inspection_output_limit_is_inconclusive_not_truncated() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    settings = Settings(DATA_MCP_ACCESS_AUDIT_MAX_ROWS=1)

    result = _auditor(rows, settings=settings).subjects_by_table(target_tables=["demo.orders"])

    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "access_inspection_result_limit_exceeded"
    assert result["results"] == []
    assert result["node_results"] == {}


def test_all_remaining_tools_mark_single_endpoint_scope() -> None:
    rows = {"node-a": _base_rows()}
    auditor = _auditor(rows)

    results = [
        auditor.subjects_by_table(target_tables=["demo.orders"]),
        auditor.resources_by_subject(target_accounts=["reader"], target_roles=[]),
        auditor.default_role_baseline(),
    ]

    assert [result["scope"] for result in results] == ["single_endpoint"] * 3
    assert all(result["cross_node_compared"] is False for result in results)
    assert all("不等于集群全局事实" in result["scope_notice"] for result in results)


def test_access_audit_version_change_fails_closed() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    base_fetch = _fetch_factory(rows)

    def fetch(target, sql, query_id, timeout_seconds, query_settings=None):
        if "version()" in sql:
            return {"data": [{"version": "23.8.10.1"}]}
        return base_fetch(target, sql, query_id, timeout_seconds, query_settings)

    auditor = AccessInspectionAuditor(Settings(), TARGET, fetch)
    result = auditor.subjects_by_table(target_tables=["demo.orders"])
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "unsupported_version:23.8.10.1"}
    ]


def test_access_audit_schema_change_fails_closed() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    base_fetch = _fetch_factory(rows)

    def fetch(target, sql, query_id, timeout_seconds, query_settings=None):
        if "system.columns" in sql and "table IN" in sql:
            return {
                "data": [
                    row
                    for row in _schema_rows()
                    if not (row["table"] == "grants" and row["name"] == "grant_option")
                ]
            }
        return base_fetch(target, sql, query_id, timeout_seconds, query_settings)

    auditor = AccessInspectionAuditor(Settings(), TARGET, fetch)
    result = auditor.subjects_by_table(target_tables=["demo.orders"])
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [
        {"node": "single_endpoint", "reason": "unsupported_schema:system.grants"}
    ]


def test_default_role_baseline_returns_only_anomalies() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    rows["node-a"]["users"].append(
        {
            "name": "legacy_reader",
            "default_roles_all": 0,
            "default_roles_list": ["role_reader"],
            "default_roles_except": [],
        }
    )
    result = _auditor(rows).default_role_baseline()
    assert result["verdict"] == "partial"
    assert result["anomalies"] == [
        {"node": "single_endpoint", "name": "legacy_reader", "default_roles_all": 0}
    ]
    assert {item["name"] for item in result["anomalies"]} == {"legacy_reader"}


def test_access_audit_uses_dedicated_result_limit_and_throw_mode() -> None:
    rows = {node: _base_rows() for node in ("node-a", "node-b")}
    seen_query_settings: list[dict[str, str]] = []
    settings = Settings(MAX_ROWS=7, DATA_MCP_ACCESS_AUDIT_MAX_ROWS=1234)

    result = _auditor(
        rows,
        settings=settings,
        seen_query_settings=seen_query_settings,
    ).subjects_by_table(target_tables=["demo.orders"])

    assert result["verdict"] == "consistent"
    assert seen_query_settings
    assert {item["max_result_rows"] for item in seen_query_settings} == {"1234"}
    assert {item["result_overflow_mode"] for item in seen_query_settings} == {"throw"}
    assert all("max_rows_to_read" not in item for item in seen_query_settings)
    assert all("max_bytes_to_read" not in item for item in seen_query_settings)
    assert all("max_memory_usage" not in item for item in seen_query_settings)


class _StubAuditor:
    def default_role_baseline(self):
        return {
            "status": "success",
            "scope": "single_endpoint",
            "verdict": "consistent",
            "anomalies": [],
        }

    def subjects_by_table(self, **kwargs):
        return {
            "status": "success",
            "scope": "single_endpoint",
            "verdict": "consistent",
            "results": [],
        }

    def resources_by_subject(self, **kwargs):
        return {
            "status": "success",
            "scope": "single_endpoint",
            "verdict": "consistent",
            "results": [],
        }


class _StubCredentials:
    def resolve(self, user, datasource="tchouse-c"):
        return CredentialRef(
            user_union_id=user.union_id,
            tchouse_account=f"ck_{user.union_id}",
            jdbc_url=(
                "jdbc:clickhouse://example.invalid:8123/default;"
                f"user=ck_{user.union_id};password=secret"
            ),
            password_secret_ref=f"memory://{user.union_id}",
            datasource=datasource,
        )


def _service_with_auditor(*, max_calls_per_turn: int = 20) -> DataMcpService:
    settings = Settings(
        METADATA_PROVIDER="memory",
        DATA_MCP_ACCESS_AUDIT_ALLOWED_UNION_IDS="on_user,on_schedule",
        DATA_MCP_ACCESS_INSPECTION_MAX_CALLS_PER_TURN=max_calls_per_turn,
    )
    container = replace(
        build_container(settings),
        credentials=_StubCredentials(),
        access_auditor_factory=lambda credential: _StubAuditor(),
    )
    return DataMcpService(container)


def test_access_inspection_allows_owner_schedule_and_rejects_union_outside_allowlist() -> None:
    service = _service_with_auditor()
    common = {
        "request_user_union_id": "on_user",
        "request_user_open_id": "ou_user",
        "request_lark_app_id": "cli_app_allowed",
    }
    denied = service.inspect_ck_subjects_by_table(
        **common, target_tables=["demo.orders"], audit_context={"sender_type": "bot"}
    )
    disallowed = service.inspect_ck_resources_by_subject(
        **{**common, "request_user_union_id": "on_other"},
        target_accounts=["reader"],
        target_roles=[],
        audit_context={"sender_type": "user"},
    )
    allowed = service.inspect_ck_resources_by_subject(
        **common,
        target_accounts=["reader"],
        target_roles=[],
        audit_context={"sender_type": "user", "turn_id": "turn-1"},
    )
    schedule = service.inspect_ck_subjects_by_table(
        **{**common, "request_user_union_id": "on_schedule"},
        target_tables=["demo.orders"],
        audit_context={
            "sender_type": "bot",
            "caller_source": "schedule_creator",
            "task_id": "task-1",
            "turn_id": "turn-schedule-1",
        },
    )
    assert denied["error_code"] == "access_audit_human_or_schedule_required"
    assert disallowed["error_code"] == "access_audit_union_id_not_allowed"
    assert allowed["verdict"] == "consistent"
    assert schedule["verdict"] == "consistent"


def test_union_allowlist_gates_all_three_audit_tools() -> None:
    service = _service_with_auditor()
    common = {
        "request_user_union_id": "on_not_allowed",
        "request_user_open_id": "ou_not_allowed",
        "request_lark_app_id": "cli_app",
    }
    human_context = {"sender_type": "user", "turn_id": "turn-human"}
    schedule_context = {
        "sender_type": "bot",
        "caller_source": "schedule_creator",
        "task_id": "task-audit",
        "turn_id": "turn-schedule",
    }

    results = [
        service.inspect_ck_subjects_by_table(
            **common,
            target_tables=["demo.orders"],
            audit_context=human_context,
        ),
        service.inspect_ck_resources_by_subject(
            **common,
            target_accounts=["reader"],
            target_roles=[],
            audit_context=human_context,
        ),
        service.audit_ck_default_role_baseline(
            **common,
            audit_context=schedule_context,
        ),
    ]

    assert [result["error_code"] for result in results] == [
        "access_audit_union_id_not_allowed",
    ] * 3


@pytest.mark.parametrize(
    "audit_context",
    [
        {"sender_type": "user", "session_id": "session-human", "turn_id": "turn-human"},
        {
            "sender_type": "bot",
            "caller_source": "schedule_creator",
            "task_id": "task-query",
            "session_id": "session-schedule",
            "turn_id": "turn-schedule",
        },
    ],
)
def test_union_allowlist_is_scoped_to_audit_tools_only(audit_context) -> None:
    service = _service_with_auditor()
    common = {
        "request_user_union_id": "on_not_allowed",
        "request_user_open_id": "ou_not_allowed",
        "request_lark_app_id": "cli_app",
    }
    sql = "SELECT 1"

    validation = service.validate_sql_for_user(
        **common,
        sql=sql,
        audit_context=audit_context,
    )
    execution = service.run_query_for_user(
        **common,
        sql=sql,
        audit_context=audit_context,
        query_plan_id=validation["query_plan_id"],
    )
    inspection = service.inspect_ck_subjects_by_table(
        **common,
        target_tables=["demo.orders"],
        audit_context=audit_context,
    )

    assert validation["status"] == "success"
    assert execution["status"] == "success"
    assert inspection["error_code"] == "access_audit_union_id_not_allowed"


def test_access_audit_factory_receives_the_callers_resolved_credential() -> None:
    settings = Settings(
        METADATA_PROVIDER="memory",
        DATA_MCP_ACCESS_AUDIT_ALLOWED_UNION_IDS="on_user",
    )
    seen: list[CredentialRef] = []

    def factory(credential):
        seen.append(credential)
        return _StubAuditor()

    service = DataMcpService(
        replace(
            build_container(settings),
            credentials=_StubCredentials(),
            access_auditor_factory=factory,
        )
    )
    result = service.inspect_ck_subjects_by_table(
        request_user_union_id="on_user",
        request_user_open_id="ou_user",
        request_lark_app_id="cli_app",
        target_tables=["demo.orders"],
        audit_context={"sender_type": "user", "turn_id": "turn-1"},
    )

    assert result["verdict"] == "consistent"
    assert len(seen) == 1
    assert seen[0].user_union_id == "on_user"
    assert seen[0].tchouse_account == "ck_on_user"


def test_access_inspection_requires_turn_and_limits_calls_per_turn() -> None:
    service = _service_with_auditor(max_calls_per_turn=1)
    common = {
        "request_user_union_id": "on_user",
        "request_user_open_id": "ou_user",
        "request_lark_app_id": "cli_app_allowed",
        "target_tables": ["demo.orders"],
    }
    missing_turn = service.inspect_ck_subjects_by_table(
        **common, audit_context={"sender_type": "user"}
    )
    first = service.inspect_ck_subjects_by_table(
        **common, audit_context={"sender_type": "user", "turn_id": "turn-1"}
    )
    second = service.inspect_ck_subjects_by_table(
        **common, audit_context={"sender_type": "user", "turn_id": "turn-1"}
    )
    next_turn = service.inspect_ck_subjects_by_table(
        **common, audit_context={"sender_type": "user", "turn_id": "turn-2"}
    )
    assert missing_turn["error_code"] == "access_inspection_turn_required"
    assert first["verdict"] == "consistent"
    assert second["error_code"] == "access_inspection_rate_limit"
    assert next_turn["verdict"] == "consistent"


def test_default_role_baseline_requires_schedule_source(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = _service_with_auditor()
    common = {
        "request_user_union_id": "on_user",
        "request_user_open_id": "ou_user",
        "request_lark_app_id": "cli_app_allowed",
    }

    human = service.audit_ck_default_role_baseline(
        **common,
        audit_context={"sender_type": "user", "turn_id": "turn-human"},
    )
    schedule = service.audit_ck_default_role_baseline(
        **common,
        audit_context={
            "sender_type": "bot",
            "caller_source": "schedule_creator",
            "task_id": "task-1",
        },
    )

    assert human["result_class"] == "policy_error"
    assert human["error_code"] == "access_audit_schedule_required"
    assert schedule["verdict"] == "consistent"
    rejected = [
        event
        for event in events
        if event.event_type == "ck_default_role_baseline"
        and event.detail["error_code"] == "access_audit_schedule_required"
    ]
    assert len(rejected) == 1
    assert rejected[0].status == "error"
    assert rejected[0].union_id == "on_user"
    assert rejected[0].detail["caller_source"] is None
    assert rejected[0].detail["task_id"] is None
    assert rejected[0].detail["turn_id"] == "turn-human"


def test_default_role_baseline_audits_union_allowlist_rejection(monkeypatch) -> None:
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    service = _service_with_auditor()

    result = service.audit_ck_default_role_baseline(
        request_user_union_id="on_not_allowed",
        request_user_open_id="ou_not_allowed",
        request_lark_app_id="cli_app",
        audit_context={
            "sender_type": "bot",
            "caller_source": "schedule_creator",
            "task_id": "task-denied",
            "turn_id": "turn-denied",
        },
    )

    assert result["error_code"] == "access_audit_union_id_not_allowed"
    rejected = [
        event
        for event in events
        if event.event_type == "ck_default_role_baseline"
    ]
    assert len(rejected) == 1
    assert rejected[0].status == "error"
    assert rejected[0].union_id == "on_not_allowed"
    assert rejected[0].detail["verdict"] == "inconclusive"
    assert rejected[0].detail["error_code"] == "access_audit_union_id_not_allowed"
    assert rejected[0].detail["caller_source"] == "schedule_creator"
    assert rejected[0].detail["task_id"] == "task-denied"
    assert rejected[0].detail["turn_id"] == "turn-denied"


ENTRY = ClickHouseJdbcTarget("http://entry.example.invalid:8123/", "default", "audit_reader", "synthetic-password")
NODES = [
    {"shard": 1, "replica": 1, "hostname": "sample-one", "endpoint": "http://first.example.invalid:8123/"},
    {"shard": 1, "replica": 2, "hostname": "sample-two", "endpoint": "http://second.example.invalid:8123/"},
]
NODE_IDS = ["node_1_1", "node_1_2"]
CONFIG = {"cluster": "sample_cluster", "nodes": NODES}


def _grant(table, *, user=None, role="role_reader", access_type="SELECT", revoke=0):
    return {
        "user_name": user, "role_name": role, "access_type": access_type,
        "database": "demo" if table else None, "table": table, "column": None,
        "is_partial_revoke": revoke, "grant_option": 0,
    }


def _table(name):
    return {"database": "demo", "name": name, "engine": "MergeTree", "engine_full": "MergeTree() ORDER BY id"}


def _snapshots():
    snapshots = {node: _base_rows() for node in NODE_IDS}
    for snapshot in snapshots.values():
        snapshot["grants"].append(_grant(None, user=ENTRY.user, role=None, access_type="SHOW TABLES"))
        snapshot["users"].append({"name": ENTRY.user, "default_roles_all": 1, "default_roles_list": [], "default_roles_except": []})
    return snapshots


class SyntheticCluster:
    def __init__(self, snapshots=None):
        self.snapshots = snapshots or _snapshots()
        self.calls: list[tuple[str, str]] = []
        self.redirect: dict[str, str] = {}
        self.modify = lambda node, sql, payload: payload
        self.topology_calls = 0

    def fetch(self, target, sql, query_id, timeout, settings):
        assert (target.user, target.password, target.database) == (ENTRY.user, ENTRY.password, ENTRY.database)
        assert settings["result_overflow_mode"] == "throw"
        assert "clusterAllReplicas" not in sql and "remote(" not in sql
        assert ENTRY.password not in sql
        self.calls.append((target.endpoint, sql))
        node = NODE_IDS[0] if target.endpoint == ENTRY.endpoint else next(
            name for name, record in zip(NODE_IDS, NODES) if record["endpoint"] == target.endpoint
        )
        node = self.redirect.get(node, node)
        identity = {"audit_host": NODES[NODE_IDS.index(node)]["hostname"], "audit_user": target.user}
        snapshot = self.snapshots[node]
        if "system.clusters" in sql:
            self.topology_calls += 1
            assert "cluster = 'sample_cluster'" in sql
            data = [{**identity, "shard_num": 1, "replica_num": i+1,
                     "host_name": record["hostname"], "port": 9000, "is_local": int(name == node)}
                    for i, (name, record) in enumerate(zip(NODE_IDS, NODES))]
        else:
            fields = re.search(r"groupArray\(\d+\)\(tuple\(([^)]+)\)\)", sql)
            assert fields, sql
            columns = fields.group(1).split(", ")
            if "version()" in sql:
                records = [{"version": "23.8.9.1"}]
            elif "system.columns" in sql and "table = 'tables'" in sql:
                records = [{"database": "system", "table": "tables", "name": name, "type": "String", "position": pos}
                           for pos, name in enumerate(("database", "name", "engine", "engine_full"), 1)]
            elif "system.columns" in sql:
                records = _schema_rows()
                for pos, row in enumerate(records, 1):
                    row["position"] = pos
                records.reverse()  # Aggregate ordering is not guaranteed.
            elif "system.role_grants" in sql:
                records = snapshot["role_grants"]
            elif "system.grants" in sql:
                records = snapshot["grants"]
            elif "system.users" in sql:
                records = snapshot["users"]
            elif "system.tables" in sql:
                records = snapshot["tables"]
                if "WHERE engine = 'Distributed'" in sql:
                    records = [row for row in records if row["engine"] == "Distributed"]
                if "(database, name) IN (" in sql:
                    pairs = set(re.findall(r"\('([^']+)', '([^']+)'\)", sql))
                    records = [row for row in records if (row["database"], row["name"]) in pairs]
            else:
                raise AssertionError(sql)
            data = [{**identity, "audit_count": str(len(records)), "audit_rows": [[record[column] for column in columns] for record in records]}]
        return {"data": self.modify(node, sql, deepcopy(data))}

    def auditor(self, config=CONFIG, max_rows=100_000):
        settings = Settings(DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES=json.dumps(config), DATA_MCP_ACCESS_AUDIT_MAX_ROWS=max_rows)
        return AccessInspectionAuditor(settings, ENTRY, self.fetch)

    def resources(self, config=CONFIG, max_rows=100_000):
        return self.auditor(config, max_rows).resources_by_subject(target_accounts=["reader"], target_roles=[])


def test_complete_cluster_distinguishes_orphan_and_partial_presence():
    rows = _snapshots()
    for snapshot in rows.values():
        snapshot["grants"].extend([_grant("missing_everywhere"), _grant("one_node_only")])
    rows[NODE_IDS[0]]["tables"].append(_table("one_node_only"))
    cluster = SyntheticCluster(rows)
    result = cluster.resources()
    assert result["status"] == "success" and result["verdict"] == "partial"
    assert result["scope"] == "configured_cluster" and result["cross_node_compared"] is True
    assert result["expected_nodes"] == result["observed_nodes"] == NODE_IDS
    assert result["resource_metadata_anomalies"] == [
        {"database": "demo", "table": "missing_everywhere", "kind": "orphan_grant", "present_on": [], "missing_on": NODE_IDS},
        {"database": "demo", "table": "one_node_only", "kind": "partial_presence", "present_on": [NODE_IDS[0]], "missing_on": [NODE_IDS[1]]},
    ]
    for node_id, records in result["node_results"].items():
        grants = {record["table"]: record["resource_kind"] for record in records if record["record_type"] == "grant"}
        assert grants["missing_everywhere"] == "orphan"
        assert grants["one_node_only"] == ("independent" if node_id == NODE_IDS[0] else "missing_on_node")
        assert any(record.get("table") == "orders" for record in records)
        assert not any(record.get("table") == "missing_everywhere" and record["record_type"] == "effective_table_access" for record in records)
    assert result["differences"]
    assert all(record["hostname"] not in json.dumps(result) for record in NODES)
    assert ENTRY.password not in json.dumps(result)


def test_complete_cluster_normal_grants_and_cross_node_grant_difference():
    cluster = SyntheticCluster()
    result = cluster.resources()
    assert result["verdict"] == "consistent" and result["resource_metadata_anomalies"] == []
    assert list(result["node_results"]) == [NODE_IDS[0]]
    assert result["results"] == [] and result["results_omitted"] == "see_node_results"
    assert result["identical_nodes"] == NODE_IDS
    cluster.snapshots[NODE_IDS[1]]["grants"] = [row for row in cluster.snapshots[NODE_IDS[1]]["grants"] if row.get("role_name") != "role_reader"]
    result = cluster.resources()
    assert result["verdict"] == "partial" and result["differences"]
    assert result["resource_metadata_anomalies"] == []
    assert list(result["node_results"]) == NODE_IDS
    assert "identical_nodes" not in result and "node_fingerprints" not in result


def test_orphan_only_remains_visible_even_with_identical_grants():
    cluster = SyntheticCluster()
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))
    result = cluster.resources()
    assert result["status"] == "success" and result["verdict"] == "partial"
    assert result["differences"] == []
    assert result["identical_nodes"] == NODE_IDS and result["results"] == []
    assert result["results_omitted"] == "see_node_results"
    assert any(row.get("resource_kind") == "orphan" for row in result["node_results"][NODE_IDS[0]])


@pytest.mark.parametrize("fault,reason", [
    ("identity", "cluster_identity_mismatch"), ("version", "cluster_version_mismatch"),
    ("timeout", "TimeoutError"), ("topology", "cluster_topology_mismatch"),
    ("overflow", "cluster_metadata_result_limit_exceeded"), ("truncated", "cluster_metadata_response_invalid"),
])
def test_incomplete_node_never_turns_into_orphan(fault, reason):
    cluster = SyntheticCluster()
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))

    def modify(node, sql, data):
        if node != NODE_IDS[1]:
            return data
        if fault == "topology" and "system.clusters" in sql:
            return data[:1]
        if fault == "version" and "version()" in sql:
            data[0]["audit_rows"] = [["23.8.10.1"]]
        if "system.tables" in sql and "(database, name) IN" in sql:
            if fault == "identity":
                data[0]["audit_user"] = "different_user"
            elif fault == "timeout":
                raise TimeoutError("synthetic timeout")
            elif fault == "overflow":
                data[0]["audit_count"] = "100001"
            elif fault == "truncated":
                data[0]["audit_count"] = "2"
        return data

    cluster.modify = modify
    result = cluster.resources()
    assert result["status"] == "error" and result["verdict"] == "inconclusive"
    assert result["results"] == [] and "resource_metadata_anomalies" not in result
    assert any(error["reason"] == reason for error in result["node_errors"])


def test_duplicate_endpoint_target_and_incomplete_config_fail_closed():
    cluster = SyntheticCluster()
    cluster.redirect[NODE_IDS[1]] = NODE_IDS[0]
    assert cluster.resources()["node_errors"] == [{"node": NODE_IDS[1], "reason": "cluster_node_mismatch"}]
    cluster = SyntheticCluster()
    incomplete = {"cluster": CONFIG["cluster"], "nodes": NODES[:1]}
    assert cluster.resources(incomplete)["node_errors"] == [{"node": "cluster", "reason": "cluster_topology_mismatch"}]
    bad = deepcopy(CONFIG)
    bad["nodes"][1]["endpoint"] = bad["nodes"][0]["endpoint"]
    assert cluster.resources(bad)["node_errors"] == [{"node": "cluster", "reason": "invalid_cluster_config"}]


def test_empty_metadata_without_caller_visibility_is_inconclusive():
    cluster = SyntheticCluster()
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))
    cluster.snapshots[NODE_IDS[1]]["grants"] = [row for row in cluster.snapshots[NODE_IDS[1]]["grants"] if row.get("user_name") != ENTRY.user]
    result = cluster.resources()
    assert result["verdict"] == "inconclusive" and result["results"] == []
    assert result["node_errors"] == [{"node": NODE_IDS[1], "reason": "resource_visibility_unproven", "database": "demo", "table": "missing_everywhere"}]


def test_topology_change_after_metadata_is_inconclusive():
    cluster = SyntheticCluster()
    def modify(node, sql, data):
        if ("system.clusters" in sql and cluster.calls[-1][0] == ENTRY.endpoint
            and any("system.tables" in previous for _, previous in cluster.calls)):
            data[0]["port"] = 9001
        return data
    cluster.modify = modify
    result = cluster.resources()
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [{"node": "cluster", "reason": "cluster_topology_mismatch"}]


def test_cluster_mode_applies_to_existing_subject_and_baseline_tools():
    auditor = SyntheticCluster().auditor()
    for result in (auditor.subjects_by_table(target_tables=["demo.orders"]), auditor.default_role_baseline()):
        assert result["status"] == "success" and result["scope"] == "configured_cluster"
        assert result["expected_nodes"] == result["observed_nodes"] == NODE_IDS


def test_caller_revocation_prevents_false_orphan_verdict():
    cluster = SyntheticCluster()
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))
    cluster.snapshots[NODE_IDS[1]]["grants"].append(
        _grant("missing_everywhere", user=ENTRY.user, role=None, access_type="SHOW TABLES", revoke=1)
    )
    result = cluster.resources()
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"][0]["reason"] == "resource_visibility_unproven"
    assert "resource_metadata_anomalies" not in result


def test_inconsistent_table_catalog_queries_are_not_proof_of_presence():
    cluster = SyntheticCluster()
    def modify(node, sql, data):
        if node == NODE_IDS[0] and "system.tables" in sql and "(database, name) IN" in sql:
            data[0]["audit_count"] = "0"
            data[0]["audit_rows"] = []
        return data
    cluster.modify = modify
    result = cluster.resources()
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [{"node": NODE_IDS[0], "reason": "cluster_metadata_changed"}]


@pytest.mark.parametrize("endpoint", [
    "http://new-user:synthetic-password@first.example.invalid:8123/",
    "http://first.example.invalid:0/",
    "http://first.example.invalid:8123/path",
    "http://first.example.invalid:8123/?user=sample",
])
def test_unsafe_endpoint_config_is_rejected_before_queries(endpoint):
    config = deepcopy(CONFIG)
    config["nodes"][0]["endpoint"] = endpoint
    cluster = SyntheticCluster()
    result = cluster.resources(config)
    assert result["node_errors"] == [{"node": "cluster", "reason": "invalid_cluster_config"}]
    assert cluster.calls == []


def test_empty_metadata_from_wrong_host_cannot_prove_absence():
    cluster = SyntheticCluster()
    # Grant one explicit resource that is absent from the second node. A reply
    # with zero rows still has to prove which node and principal served it.
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))
        snapshot["grants"] = [row for row in snapshot["grants"] if row.get("table") != "orders"]
    def modify(node, sql, data):
        if node == NODE_IDS[1] and "system.tables" in sql and "(database, name) IN" in sql:
            assert data[0]["audit_count"] == "0"
            data[0]["audit_host"] = NODES[0]["hostname"]
        return data
    cluster.modify = modify
    result = cluster.resources()
    assert result["verdict"] == "inconclusive"
    assert result["node_errors"] == [{"node": NODE_IDS[1], "reason": "cluster_identity_mismatch"}]


def test_cluster_aggregate_rejects_complete_but_over_limit_response():
    cluster = AuditCluster.from_config(json.dumps(CONFIG), ENTRY, max_rows=2)
    node = cluster.nodes[NODE_IDS[0]]
    def fetch(target, sql):
        assert target == node.target and "groupArray(3)" in sql
        return [{"audit_host": node.hostname, "audit_user": ENTRY.user,
                 "audit_count": "3", "audit_rows": [["sample_one"], ["sample_two"], ["sample_three"]]}]
    with pytest.raises(RuntimeError, match="cluster_metadata_result_limit_exceeded"):
        cluster.query_rows(fetch, node, "SELECT name FROM system.tables", ("name",))


@pytest.mark.parametrize("endpoint,error_node", [
    (ENTRY.endpoint, "cluster"),
    (NODES[1]["endpoint"], NODE_IDS[1]),
])
def test_topology_response_user_must_match_trusted_caller(endpoint, error_node):
    cluster = SyntheticCluster()

    def modify(node, sql, data):
        if "system.clusters" in sql and cluster.calls[-1][0] == endpoint:
            for row in data:
                row["audit_user"] = "different_user"
        return data

    cluster.modify = modify
    result = cluster.resources()
    assert result["status"] == "error" and result["verdict"] == "inconclusive"
    assert result["results"] == [] and "resource_metadata_anomalies" not in result
    assert result["node_errors"] == [{"node": error_node, "reason": "cluster_identity_mismatch"}]


def test_table_metadata_schema_fingerprints_must_match_across_nodes():
    cluster = SyntheticCluster()
    for snapshot in cluster.snapshots.values():
        snapshot["grants"].append(_grant("missing_everywhere"))

    def modify(node, sql, data):
        if node == NODE_IDS[1] and "system.columns" in sql and "table = 'tables'" in sql:
            # Both nodes expose the required four column names in the correct
            # order, but one column's type has changed on the second node.
            for row in data[0]["audit_rows"]:
                if row[2] == "engine_full":
                    row[3] = "Nullable(String)"
        return data

    cluster.modify = modify
    result = cluster.resources()
    assert result["status"] == "error" and result["verdict"] == "inconclusive"
    assert result["error_code"] == "access_inspection_metadata_incomplete"
    assert result["results"] == [] and "resource_metadata_anomalies" not in result
    assert result["node_errors"] == [{"node": "cluster", "reason": "cluster_schema_mismatch"}]


def _cluster_result_scope():
    return {"scope": "configured_cluster", "expected_nodes": NODE_IDS, "observed_nodes": NODE_IDS}


def test_identical_cluster_rows_are_compacted_without_changing_record_union():
    # Independent scale fixture: a power-of-two set of fabricated permissions.
    rows = [
        {"record_type": "grant", "subject_type": "role", "subject_name": "sample_role",
         "database": "sample_db", "table": f"sample_table_{i}", "access_type": "SELECT",
         "source_subject_type": "role", "source_subject_name": "sample_role",
         "role_path": [f"sample_role_{i}_{j}_{'x' * 32}" for j in range(6)],
         "resource_kind": "independent", "is_partial_revoke": 0, "grant_option": 0,
         "has_column_grants": i % 4 != 0, **({"column": f"sample_field_{i}"} if i % 4 != 0 else {})}
        for i in range(3 * 2 ** 11)
    ]
    full = {NODE_IDS[1]: list(reversed(rows)), NODE_IDS[0]: rows}
    result = _inspection_result(_cluster_result_scope(), mode="resources_by_subject", node_results=full, max_rows=100_000)
    assert result["status"] == "success" and result["verdict"] == "consistent"
    assert result["results"] == [] and result["results_omitted"] == "see_node_results"
    assert len(result["node_results"][NODE_IDS[0]]) == len(rows)
    assert result["identical_nodes"] == NODE_IDS
    assert list(result["node_results"]) == [NODE_IDS[0]]
    assert result["differences"] == []
    def ordered(value):
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    # Consumers taking the union of node_results records see the same records.
    assert {ordered(row) for records in full.values() for row in records} == {
        ordered(row) for records in result["node_results"].values() for row in records
    }
    for node, records in full.items():
        assert result["node_fingerprints"][node] == hashlib.sha256(ordered(sorted(records, key=ordered)).encode()).hexdigest()
    old_shape = {**result, "results": rows, "node_results": full}
    old_shape.pop("identical_nodes"); old_shape.pop("node_fingerprints"); old_shape.pop("results_omitted")
    assert len(ordered(result).encode()) < len(ordered(old_shape).encode()) * 0.40


def test_cluster_role_path_order_difference_is_not_compacted():
    row = {"record_type": "grant", "subject_type": "role", "subject_name": "sample_role",
           "role_path": ["sample_first", "sample_second"]}
    rows = {NODE_IDS[0]: [row], NODE_IDS[1]: [{**row, "role_path": list(reversed(row["role_path"]))}]}
    result = _inspection_result(_cluster_result_scope(), mode="resources_by_subject", node_results=rows, max_rows=100)
    assert result["verdict"] == "partial"
    assert result["node_results"] == rows and result["results"] == []
    assert len(result["differences"]) == 2
    assert "identical_nodes" not in result and "node_fingerprints" not in result


def test_incomplete_cluster_cannot_claim_identical_records():
    result = _inspection_result(_cluster_result_scope(), mode="resources_by_subject",
                                node_results={NODE_IDS[0]: []}, max_rows=100)
    assert result["verdict"] == "inconclusive" and result["results"] == []
    assert result["node_errors"] == [{"node": "cluster", "reason": "cluster_topology_mismatch"}]
    assert "identical_nodes" not in result and "node_fingerprints" not in result


def test_cluster_holders_keep_results_and_omit_duplicate_node_records():
    result = SyntheticCluster().auditor().subjects_by_table(target_tables=["demo.orders"])
    assert result["status"] == "success" and result["verdict"] == "consistent"
    assert result["identical_nodes"] == NODE_IDS
    assert result["node_results"] == {NODE_IDS[0]: []}
    assert result["node_results_omitted"] == "see_results" and "results_omitted" not in result
    assert any(row["subject_name"] == "reader" for row in result["results"])
    fingerprint = hashlib.sha256(json.dumps(result["results"], ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    assert result["node_fingerprints"] == dict.fromkeys(NODE_IDS, fingerprint)


def test_compacted_resource_audit_preserves_record_count_in_audit_log(monkeypatch):
    events = []
    monkeypatch.setattr(service_module.audit_logger, "emit", events.append)
    compact = SyntheticCluster().resources()
    expected_count = len(next(iter(compact["node_results"].values())))
    assert expected_count and compact["results"] == []
    monkeypatch.setattr(_StubAuditor, "resources_by_subject", lambda self, **kwargs: compact)
    service = _service_with_auditor()
    result = service.inspect_ck_resources_by_subject(
        request_user_union_id="on_user", request_user_open_id="ou_user", request_lark_app_id="cli_app_allowed",
        target_accounts=["reader"], target_roles=[], audit_context={"sender_type": "user", "turn_id": "sample_turn"},
    )
    assert result == compact
    event = next(event for event in events if event.event_type == "ck_access_resources_by_subject")
    assert event.detail["result_count"] == expected_count
    assert event.detail["node_result_count"] == expected_count


def _table_access_cluster():
    fixture = SyntheticCluster()
    for node in fixture.snapshots.values():
        node["tables"][0]["engine_full"] = "Distributed(sample_cluster, `demo`, 'warehouse_part', rand())"
        node["tables"][1]["name"] = "warehouse_part"
    return fixture


def test_amber_table_access_counts_only_direct_or_default_role_closure():
    fixture = _table_access_cluster()
    for node in fixture.snapshots.values():
        node["grants"].append(_grant("warehouse_part", role="nested"))
        node["role_grants"].append({
            **node["role_grants"][0],
            "user_name": None, "role_name": "role_reader", "granted_role_name": "nested",
            "granted_role_is_default": 0,
        })

    def access():
        return fixture.auditor().table_access(accounts=["reader"], tables=["demo.orders"])["reader"]["demo.orders"]

    assert access() == {"access": "granted", "missing": []}
    for node in fixture.snapshots.values():
        node["role_grants"][0]["granted_role_is_default"] = 0
        node["grants"].append(_grant("orders", user="reader", role=None))
    assert access() == {"access": "missing", "missing": ["demo.warehouse_part"]}
    for node in fixture.snapshots.values():
        node["grants"].append({**_grant("warehouse_part", user="reader", role=None), "column": "id"})
    assert access() == {"access": "missing", "missing": ["demo.warehouse_part"]}
    for node in fixture.snapshots.values():
        node["role_grants"][0]["granted_role_is_default"] = 1
        node["grants"].append({**_grant("warehouse_part", role="nested", revoke=1), "column": "restricted"})
    assert access() == {"access": "missing", "missing": ["demo.warehouse_part"]}


@pytest.mark.parametrize("anomaly", ["missing", "target", "privileges", "partial_columns", "node_error", "foreign_cluster", "no_config"])
def test_amber_table_access_marks_incomplete_cluster_observations_unknown(anomaly):
    fixture = _table_access_cluster()
    for node in fixture.snapshots.values():
        node["grants"].append(_grant("warehouse_part"))
    peer = fixture.snapshots[NODE_IDS[1]]
    if anomaly == "missing":
        peer["tables"].pop()
    elif anomaly == "target":
        peer["tables"][0]["engine_full"] = "Distributed('sample_cluster', 'demo', 'other_part')"
        peer["tables"].append(_table("other_part"))
    elif anomaly == "privileges":
        peer["grants"].pop()
    elif anomaly == "partial_columns":
        for index, node in enumerate(fixture.snapshots.values()):
            node["grants"][-1]["column"] = f"column_{index}"
    elif anomaly == "node_error":
        def modify(node, sql, payload):
            if node == NODE_IDS[1] and "system.tables AS catalog" in sql:
                raise TimeoutError("synthetic")
            return payload
        fixture.modify = modify
    elif anomaly == "foreign_cluster":
        for node in fixture.snapshots.values():
            node["tables"][0]["engine_full"] = "Distributed('other_cluster', 'demo', 'warehouse_part')"
    auditor = fixture.auditor() if anomaly != "no_config" else AccessInspectionAuditor(
        Settings(DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES=""), ENTRY, fixture.fetch,
    )
    result = auditor.table_access(accounts=["reader"], tables=["demo.orders", "demo.absent"])
    assert result["reader"] == {
        name: {"access": "unknown", "missing": []} for name in ("demo.orders", "demo.absent")
    }
    if anomaly == "no_config":
        assert fixture.calls == []

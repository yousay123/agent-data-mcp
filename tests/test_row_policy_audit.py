import json
from io import BytesIO
from urllib.error import HTTPError

import pytest

from agent_data_mcp.row_policy_audit import (
    inspect_row_policies,
    project_row_policy_metadata,
    subjects_with_row_policy_status,
)
from tests.test_access_audit import CONFIG, NODE_IDS, SyntheticCluster, _grant, _snapshots, _table


def _policy(table, value):
    return {
        "short_name": f"sample_{table or 'database'}", "database": "demo", "table": table,
        "select_filter": f"synthetic_key = {value}", "is_restrictive": 1,
        "apply_to_all": 0, "apply_to_list": ["sample_operator", "sample_reader"], "apply_to_except": [],
    }


def _row_policy_cluster():
    snapshots = _snapshots()
    for snapshot in snapshots.values():
        snapshot["tables"] = [
            {**_table("shipments"), "engine": "Distributed",
             "engine_full": "Distributed('sample_cluster', 'demo', 'shipment_storage', rand())"},
            _table("shipment_storage"),
        ]
        snapshot["row_policies"] = [_policy("", 4 + 3), _policy("shipment_storage", 4 * 3)]
    return SyntheticCluster(snapshots)


def _inspect(cluster, names=None, **options):
    return inspect_row_policies(cluster.auditor(**options), names or ["demo.shipments"])


def test_database_policy_and_actual_backing_are_included_and_member_order_is_ignored():
    cluster = _row_policy_cluster()
    cluster.snapshots[NODE_IDS[1]]["row_policies"][0]["apply_to_list"].reverse()
    cluster.snapshots[NODE_IDS[1]]["tables"][0]["engine_full"] = (
        "Distributed(sample_cluster, demo, shipment_storage, rand())"
    )
    result = _inspect(cluster)
    assert result["verdict"] == "consistent"
    assert result["observed_nodes"] == NODE_IDS
    tables = {table["table"]: table["nodes"] for table in result["tables"]}
    for node in NODE_IDS:
        assert tables["shipments"][node] == {
            "exists": True, "rule_count": 1, "distributed_target": "demo.shipment_storage", "object_type": "table",
        }
        assert tables["shipment_storage"][node]["rule_count"] == 2
        assert {rule["table"] for rule in result["node_results"][node]} == {"", "shipment_storage"}
        assert all(rule["node"] == node for rule in result["node_results"][node])


def test_equal_rule_counts_with_different_content_and_missing_table_are_reported():
    cluster = _row_policy_cluster()
    cluster.snapshots[NODE_IDS[1]]["row_policies"][1] = _policy("shipment_storage", 4 + 4)
    cluster.snapshots[NODE_IDS[1]]["tables"].append(_table("right_only"))
    result = _inspect(cluster, ["demo.shipments", "demo.right_only", "demo.missing"])
    assert result["verdict"] == "inconsistent"
    assert result["missing_tables"] == ["demo.missing"]
    diffs = {entry["table"]: entry for entry in result["differences"]}
    assert diffs["right_only"]["presence_or_mapping_differs"]
    assert len(diffs["shipment_storage"]["rules"]) == 2
    assert not diffs["shipment_storage"]["presence_or_mapping_differs"]
    states = {table["table"]: table["nodes"] for table in result["tables"]}
    assert not states["right_only"][NODE_IDS[0]]["exists"]
    assert states["right_only"][NODE_IDS[1]]["exists"]
    assert [states["shipment_storage"][node]["rule_count"] for node in NODE_IDS] == [2, 2]


def test_confirmed_absence_and_confirmed_zero_have_distinct_table_states():
    cluster = _row_policy_cluster()
    for snapshot in cluster.snapshots.values():
        snapshot["row_policies"] = []
    result = _inspect(cluster, ["demo.shipment_storage", "demo.missing"])
    states = {table["table"]: table["nodes"] for table in result["tables"]}
    assert result["verdict"] == "partially_not_found"
    assert result["missing_tables"] == ["demo.missing"]
    assert project_row_policy_metadata(result)["missing_tables"] == ["demo.missing"]
    assert all(states["shipment_storage"][node]["rule_count"] == 0 for node in NODE_IDS)
    assert all(states["shipment_storage"][node]["exists"] for node in NODE_IDS)
    assert all(not states["missing"][node]["exists"] for node in NODE_IDS)
    assert all(states["missing"][node]["rule_count"] is None for node in NODE_IDS)
    missing = _inspect(cluster, ["demo.missing", "demo.also_missing"])
    assert missing["verdict"] == "not_found"
    assert missing["missing_tables"] == ["demo.also_missing", "demo.missing"]


@pytest.mark.parametrize(("fault", "reason"), [
    ("permission", "row_policy_permission_denied"),
    ("overflow", "row_policy_result_limit_exceeded"),
    ("timeout", "TimeoutError"),
    ("invalid_response", "cluster_metadata_response_invalid"),
    ("repeated_node", "cluster_node_mismatch"),
])
def test_one_failed_read_leaves_counts_and_verdict_unconfirmed(fault, reason):
    cluster = _row_policy_cluster()

    def change(node, sql, data):
        if node == NODE_IDS[1] and "system.row_policies" in sql:
            if fault == "permission":
                raise HTTPError("http://test.invalid/", 500, "synthetic", {}, BytesIO(
                    b"Code: 497. DB::Exception: synthetic driver details. (ACCESS_DENIED)"
                ))
            if fault == "timeout":
                raise TimeoutError("synthetic driver detail")
            if fault == "overflow":
                data[0]["audit_count"] = "100001"
            elif fault == "invalid_response":
                data[0]["audit_rows"].pop()
        return data

    cluster.modify = change
    if fault == "repeated_node":
        cluster.redirect[NODE_IDS[1]] = NODE_IDS[0]
    result = _inspect(cluster)
    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == reason
    assert not result["cross_node_compared"]
    assert "tables" not in result and "node_results" not in result


def test_single_node_and_unresolved_mapping_do_not_report_consistency():
    cluster = _row_policy_cluster()
    result = _inspect(cluster, config={**CONFIG, "nodes": CONFIG["nodes"][:1]})
    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "row_policy_cluster_required"
    assert not cluster.calls
    cluster.snapshots[NODE_IDS[1]]["tables"][0]["engine_full"] = (
        "Distributed('sample_cluster', currentDatabase(), shipment_storage)"
    )
    result = _inspect(cluster)
    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "distributed_mapping_unresolved"
    assert not any("system.row_policies" in sql for _, sql in cluster.calls)


def test_missing_metadata_without_visibility_cannot_prove_table_absence():
    cluster = _row_policy_cluster()
    cluster.snapshots[NODE_IDS[1]]["tables"].pop()
    cluster.snapshots[NODE_IDS[1]]["grants"] = []
    result = _inspect(cluster)
    assert result["verdict"] == "inconclusive"
    assert result["error_code"] == "row_policy_table_visibility_unproven"


def test_metadata_keeps_assignments_and_filter_summary_but_never_the_filter():
    cluster = _row_policy_cluster()
    for snapshot in cluster.snapshots.values():
        snapshot["row_policies"][0]["select_filter"] = "1"
        snapshot["row_policies"][1]["apply_to_all"] = 1
        snapshot["row_policies"][1]["apply_to_list"] = []
        snapshot["row_policies"][1]["apply_to_except"] = ["sample_except_a", "sample_except_b"]
    cluster.snapshots[NODE_IDS[1]]["row_policies"][1]["select_filter"] = "synthetic_key = 9 + 5"
    full = _inspect(cluster)
    result = project_row_policy_metadata(full)
    rendered = json.dumps(result)
    assert "select_filter" not in rendered
    assert "synthetic_key = " not in rendered
    assert full["node_results"][NODE_IDS[1]][1]["select_filter"] == "synthetic_key = 9 + 5"
    for node in NODE_IDS:
        rules = {rule["table"]: rule for rule in result["node_results"][node]}
        assert rules[""]["filter_summary"] == {
            "kind": "always_true", "columns": [], "same_on_all_nodes": True,
        }
        assert rules["shipment_storage"]["apply_to_except"] == ["sample_except_a", "sample_except_b"]
        assert rules["shipment_storage"]["filter_summary"] == {
            "kind": "expression", "columns": ["synthetic_key"], "same_on_all_nodes": False,
        }
    assert len(result["differences"][0]["rules"]) == 2


@pytest.mark.parametrize(("engine", "object_type"), [
    ("View", "view"), ("MaterializedView", "materialized_view"),
])
def test_views_are_identified_without_expanding_their_sources(engine, object_type):
    cluster = _row_policy_cluster()
    definition = "SELECT synthetic_column FROM demo.shipment_storage"
    for snapshot in cluster.snapshots.values():
        snapshot["tables"].append({**_table("sample_view"), "engine": engine, "engine_full": definition})
    result = _inspect(cluster, ["demo.sample_view"])
    assert result["verdict"] == "consistent"
    assert len(result["tables"]) == 1
    entry = result["tables"][0]
    assert entry["view_base_tables_checked"] is False
    assert all(state["object_type"] == object_type for state in entry["nodes"].values())
    assert all(state["distributed_target"] is None for state in entry["nodes"].values())
    assert all(rule["table"] == "" for rows in result["node_results"].values() for rule in rows)
    assert definition not in json.dumps(result)
    assert not any("shipment_storage" in sql for _, sql in cluster.calls)
    assert project_row_policy_metadata(result)["tables"] == result["tables"]


def test_views_with_different_object_types_across_nodes_are_inconsistent():
    cluster = _row_policy_cluster()
    cluster.snapshots[NODE_IDS[0]]["tables"].append({**_table("sample_view"), "engine": "View"})
    cluster.snapshots[NODE_IDS[1]]["tables"].append({**_table("sample_view"), "engine": "MaterializedView"})
    result = _inspect(cluster, ["demo.sample_view"])
    assert result["verdict"] == "inconsistent"
    assert result["tables"][0]["view_base_tables_checked"] is False


@pytest.mark.parametrize(("policy_table", "expected"), [
    ("", {"demo.shipments": "present", "demo.unrelated_sample": "present"}),
    ("shipment_storage", {"demo.shipments": "present", "demo.unrelated_sample": "absent"}),
    ("shipments", {"demo.shipments": "present", "demo.unrelated_sample": "absent"}),
    (None, {"demo.shipments": "absent", "demo.unrelated_sample": "absent"}),
])
def test_subjects_row_policy_presence_preserves_original_audit_and_never_reads_filters(policy_table, expected):
    cluster = _row_policy_cluster()
    for snapshot in cluster.snapshots.values():
        snapshot["tables"].append(_table("unrelated_sample"))
        snapshot["grants"].append(_grant("shipments"))
        snapshot["row_policies"] = [] if policy_table is None else [
            _policy(policy_table, 4 * 3), {**_policy(policy_table, 4 + 3), "short_name": "sample_second"},
        ]
    names = list(expected)
    auditor = cluster.auditor()
    original = auditor.subjects_by_table(target_tables=names)
    result = subjects_with_row_policy_status(auditor, names)
    assert result.pop("row_policy_status") == expected
    assert result.pop("audit_id") != original.pop("audit_id")
    assert result == original
    assert result["node_results_omitted"] == "see_results"
    assert any(row["permission_class"] == "full_table" for row in result["results"])
    policy_queries = [sql for _, sql in cluster.calls if "system.row_policies" in sql]
    assert len(policy_queries) == len(NODE_IDS)
    assert all("select_filter" not in sql and "apply_to_list" not in sql for sql in policy_queries)


@pytest.mark.parametrize("engine", ["View", "MaterializedView"])
@pytest.mark.parametrize(("policy_scope", "expected"), [
    ("source_only", "unknown"),
    ("direct", "present"),
    ("database", "present"),
])
def test_subjects_view_status_when_source_tables_are_outside_the_audit(engine, policy_scope, expected):
    cluster = _row_policy_cluster()
    view = "sample_view"
    policies = {"source_only": "shipment_storage", "direct": view, "database": ""}
    for snapshot in cluster.snapshots.values():
        snapshot["tables"].append({**_table(view), "engine": engine})
        snapshot["grants"].append(_grant(view))
        snapshot["row_policies"] = [_policy(policies[policy_scope], 3 * 5)]

    result = subjects_with_row_policy_status(cluster.auditor(), [f"demo.{view}"])

    assert result["row_policy_status"] == {f"demo.{view}": expected}
    assert any(row["permission_class"] == "full_table" for row in result["results"])
    rule_queries = [sql for _, sql in cluster.calls if "system.row_policies" in sql]
    assert len(rule_queries) == len(NODE_IDS)
    assert not any("shipment_storage" in sql for sql in rule_queries)


@pytest.mark.parametrize("failure", ["denied", "timeout", "invalid_mapping", "single_node"])
def test_subjects_row_policy_failure_leaves_grant_audit_usable(failure):
    cluster = _row_policy_cluster()
    names = ["demo.shipments"]

    def change(node, sql, rows):
        if failure == "single_node" and "system.clusters" in sql:
            return rows[:1]
        if node == NODE_IDS[1] and "system.row_policies" in sql:
            if failure == "denied":
                raise HTTPError("http://test.invalid/", 403, "synthetic", {}, BytesIO())
            if failure == "timeout":
                raise TimeoutError()
        return rows

    cluster.modify = change
    if failure == "invalid_mapping":
        cluster.snapshots[NODE_IDS[1]]["tables"][0]["engine_full"] = (
            "Distributed('sample_cluster', currentDatabase(), shipment_storage)"
        )
    auditor = cluster.auditor(config={**CONFIG, "nodes": CONFIG["nodes"][:1]} if failure == "single_node" else CONFIG)
    original = auditor.subjects_by_table(target_tables=names)
    result = subjects_with_row_policy_status(auditor, names)
    assert result.pop("row_policy_status") == {"demo.shipments": "unknown"}
    result.pop("audit_id")
    original.pop("audit_id")
    assert result == original

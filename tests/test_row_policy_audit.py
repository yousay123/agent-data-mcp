import json
from io import BytesIO
from urllib.error import HTTPError

import pytest

from agent_data_mcp.row_policy_audit import inspect_row_policies, project_row_policy_metadata
from tests.test_access_audit import CONFIG, NODE_IDS, SyntheticCluster, _snapshots, _table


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
            "exists": True, "rule_count": 1, "distributed_target": "demo.shipment_storage",
        }
        assert tables["shipment_storage"][node]["rule_count"] == 2
        assert {rule["table"] for rule in result["node_results"][node]} == {"", "shipment_storage"}
        assert all(rule["node"] == node for rule in result["node_results"][node])


def test_equal_rule_counts_with_different_content_and_missing_table_are_reported():
    cluster = _row_policy_cluster()
    cluster.snapshots[NODE_IDS[1]]["row_policies"][1] = _policy("shipment_storage", 4 + 4)
    cluster.snapshots[NODE_IDS[1]]["tables"].append(_table("right_only"))
    result = _inspect(cluster, ["demo.shipments", "demo.right_only"])
    assert result["verdict"] == "inconsistent"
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
    assert result["verdict"] == "consistent"
    assert all(states["shipment_storage"][node]["rule_count"] == 0 for node in NODE_IDS)
    assert all(states["shipment_storage"][node]["exists"] for node in NODE_IDS)
    assert all(not states["missing"][node]["exists"] for node in NODE_IDS)
    assert all(states["missing"][node]["rule_count"] is None for node in NODE_IDS)
    assert _inspect(cluster, ["demo.missing"])["verdict"] == "not_found"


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

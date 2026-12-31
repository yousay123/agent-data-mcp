"""Inspect scoped row policies across the caller's configured ClickHouse nodes."""

import re
from collections import Counter
from functools import partial
from time import monotonic
from typing import Any, Callable
from urllib.error import HTTPError
from uuid import uuid4

from sqlglot import exp

from agent_data_mcp.access_audit import (
    SUPPORTED_CK_VERSION,
    AccessInspectionAuditor,
    SnapshotQuery,
    _access_snapshot,
    _canonical_json,
    _metadata_visibility_errors,
    _parse_distributed_target,
    _quote_literal,
    _resource_metadata_anomalies,
    _safe_reason,
    _SYSTEM_TABLES_PROJECTION,
    _validate_cluster_table_rows,
    _validate_table,
    _INSPECTION_TABLE_LIMIT,
)
from agent_data_mcp.access_audit_cluster import AuditCluster, Query
from agent_data_mcp.db.query_executor import QueryResponseTooLarge, clickhouse_error_identity, read_http_error_body
from agent_data_mcp.db.sql_parser import parse_one_sql

_POLICY_FIELDS = (
    "short_name", "database", "table", "select_filter", "is_restrictive",
    "apply_to_all", "apply_to_list", "apply_to_except",
)

_POLICY_STATUS_BUDGET_SECONDS = 5
_OBJECT_TYPES = {"View": "view", "MaterializedView": "materialized_view"}


def inspect_row_policies(auditor: AccessInspectionAuditor, target_tables: list[str]) -> dict[str, Any]:
    return _inspect(auditor, target_tables, auditor.query_direct, _row_policies)


def subjects_with_row_policy_status(
    auditor: AccessInspectionAuditor, target_tables: list[str],
) -> dict[str, Any]:
    result = auditor.subjects_by_table(target_tables=target_tables)
    if result["status"] != "success":
        return result

    statuses = dict.fromkeys(result["target_tables"], "unknown")
    deadline = monotonic() + min(_POLICY_STATUS_BUDGET_SECONDS, auditor.settings.query_timeout_seconds)

    def query(target, sql):
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError("row_policy_status_budget_exhausted")
        return auditor.query_direct(target, sql, timeout_seconds=remaining)

    evidence = _inspect(auditor, result["target_tables"], query, _row_policy_scopes)
    if evidence["status"] == "success":
        tables_by_name = {
            f'{entry["database"]}.{entry["table"]}': entry for entry in evidence["tables"]
        }
        for table in statuses:
            entry = tables_by_name[table]
            counts = [
                count
                for node, state in entry["nodes"].items()
                for count in _policy_scope_counts(node, state, tables_by_name)
            ]
            if None in counts:
                continue
            if any(counts):
                statuses[table] = "present"
            elif entry.get("view_base_tables_checked") is not False:
                statuses[table] = "absent"
    return {**result, "row_policy_status": statuses}


def _policy_scope_counts(node, state, tables_by_name):
    yield state["rule_count"]
    backing = state["distributed_target"]
    if backing:
        yield tables_by_name[backing]["nodes"][node]["rule_count"]


def _inspect(
    auditor: AccessInspectionAuditor,
    target_tables: list[str],
    query: Query,
    read_policies: Callable[[SnapshotQuery, set[tuple[str, str]]], list[dict[str, Any]]],
) -> dict[str, Any]:
    if not 1 <= len(target_tables) <= _INSPECTION_TABLE_LIMIT:
        raise ValueError("target_tables must contain 1..50 database.table names")
    target_tables = sorted({_validate_table(table) for table in target_tables})
    resources = {tuple(table.split(".", 1)) for table in target_tables}
    result: dict[str, Any] = {
        "audit_id": f"access_audit_{uuid4().hex}",
        "scope": "configured_cluster",
        "execution_identity": "caller_bound",
        "target_tables": target_tables,
        "expected_nodes": [],
        "observed_nodes": [],
        "cross_node_compared": False,
    }
    current_node = "cluster"
    try:
        configured = auditor.settings.access_audit_cluster_nodes.strip()
        if not configured:
            raise RuntimeError("row_policy_cluster_required")
        cluster = AuditCluster.from_config(configured, auditor.target, auditor.settings.access_audit_max_rows)
        result["expected_nodes"] = list(cluster.nodes)
        if len(cluster.nodes) < 2:
            raise RuntimeError("row_policy_cluster_required")
        topology = cluster.topology(query)

        metadata = {}
        mappings = {}
        for current_node, node in cluster.nodes.items():
            cluster.assert_topology(query, topology, node)
            read = partial(cluster.query_rows, query, node)

            if read("SELECT version() AS version", ("version",)) != [{"version": SUPPORTED_CK_VERSION}]:
                raise RuntimeError("cluster_version_mismatch")
            tables = _table_metadata(read, resources)
            metadata[current_node] = tables
            mappings[current_node] = {
                name: _backing_table(row, cluster.name)
                for name, row in tables.items()
                if row["engine"] == "Distributed"
            }

        backing = {table for node_mappings in mappings.values() for table in node_mappings.values()}
        all_resources = resources | backing
        rows_by_node = {}
        total = 0
        for current_node, node in cluster.nodes.items():
            read = partial(cluster.query_rows, query, node)

            tables = metadata[current_node]
            # Read only newly discovered names. Missing entries are established
            # separately using the caller's own effective visibility grants.
            tables.update(_table_metadata(read, backing - resources))
            missing = all_resources - tables.keys()
            if missing:
                scoped = {current_node: list(tables.values())}
                anomalies = _resource_metadata_anomalies(sorted(missing), scoped)
                if _metadata_visibility_errors(anomalies, {current_node: _access_snapshot(read)}, auditor.target.user):
                    raise RuntimeError("row_policy_table_visibility_unproven")
            if any(tables[name]["engine"] == "Distributed" for name in backing & tables.keys()):
                raise RuntimeError("distributed_mapping_unresolved")
            policies = read_policies(read, all_resources)
            total += len(policies)
            if total > auditor.settings.access_audit_max_rows:
                raise RuntimeError("cluster_metadata_result_limit_exceeded")
            cluster.assert_topology(query, topology, node)
            rows_by_node[current_node] = policies
            result["observed_nodes"].append(current_node)
        current_node = "cluster"
        cluster.assert_topology(query, topology)
    except Exception as exc:  # incomplete evidence cannot establish zero or equality
        reason = _row_policy_failure(exc)
        return {
            **result, "status": "error", "verdict": "inconclusive",
            "error_code": reason, "node_errors": [{"node": current_node, "reason": reason}],
        }

    tables, differences = _compare_tables(all_resources, metadata, mappings, rows_by_node)
    missing_tables = [
        f'{entry["database"]}.{entry["table"]}' for entry in tables
        if (entry["database"], entry["table"]) in resources and entry["verdict"] == "not_found"
    ]
    verdict = "consistent"
    if differences:
        verdict = "inconsistent"
    elif missing_tables:
        verdict = "not_found" if len(missing_tables) == len(target_tables) else "partially_not_found"
    return {
        **result, "status": "success", "cross_node_compared": True,
        "verdict": verdict,
        "missing_tables": missing_tables,
        "tables": tables,
        "node_results": {
            node: [{"node": node, **rule} for rule in rules]
            for node, rules in rows_by_node.items()
        },
        "differences": differences,
    }


def _table_metadata(read: SnapshotQuery, resources: set[tuple[str, str]]) -> dict[tuple[str, str], dict[str, Any]]:
    if not resources:
        return {}
    rows = read(
        "SELECT database, name, engine, "
        "if(engine IN ('View', 'MaterializedView'), '', catalog.engine_full) AS engine_full "
        "FROM system.tables AS catalog "
        f"WHERE (database, name) IN ({_tuples(resources)})",
        _SYSTEM_TABLES_PROJECTION,
    )
    _validate_cluster_table_rows(resources, rows, [row for row in rows if row.get("engine") == "Distributed"])
    return {(row["database"], row["name"]): row for row in rows}


def _backing_table(row: dict[str, Any], expected_cluster: str) -> tuple[str, str]:
    target = _parse_distributed_target(row["engine_full"], expected_cluster=expected_cluster)
    if target is None:
        raise RuntimeError("distributed_mapping_unresolved")
    return target


def _tuples(resources: set[tuple[str, str]]) -> str:
    literals = [
        (_quote_literal(database), _quote_literal(table) if table else "''")
        for database, table in sorted(resources)
    ]
    return ", ".join(f"({database}, {table})" for database, table in literals)


def _policy_scopes(resources: set[tuple[str, str]]) -> set[tuple[str, str]]:
    # ClickHouse 23.8 stores ON db.* with an empty table field.
    return resources | {(database, "") for database, _ in resources}


def _row_policy_scopes(read: SnapshotQuery, resources: set[tuple[str, str]]) -> list[dict[str, Any]]:
    scopes = _policy_scopes(resources)
    rows = read(
        "SELECT DISTINCT database, table FROM system.row_policies "
        f"WHERE (database, table) IN ({_tuples(scopes)})",
        ("database", "table"),
    )
    observed = set()
    for row in rows:
        scope = (row["database"], row["table"])
        if not all(isinstance(value, str) for value in scope) or scope not in scopes or scope in observed:
            raise RuntimeError("cluster_metadata_response_invalid")
        observed.add(scope)
    return rows


def _row_policies(read: SnapshotQuery, resources: set[tuple[str, str]]) -> list[dict[str, Any]]:
    scopes = _policy_scopes(resources)
    rows = read(
        f"SELECT {', '.join(_POLICY_FIELDS)} FROM system.row_policies "
        f"WHERE (database, table) IN ({_tuples(scopes)})",
        _POLICY_FIELDS,
    )
    for row in rows:
        if (
            not all(isinstance(row[field], str) for field in ("short_name", "database", "table"))
            or not row["short_name"] or (row["database"], row["table"]) not in scopes
            or not (row["select_filter"] is None or isinstance(row["select_filter"], str))
            or any(type(row[field]) is not int or row[field] not in (0, 1)
                   for field in ("is_restrictive", "apply_to_all"))
        ):
            raise RuntimeError("cluster_metadata_response_invalid")
        for field in ("apply_to_list", "apply_to_except"):
            members = row[field]
            if not isinstance(members, list) or not all(isinstance(member, str) for member in members):
                raise RuntimeError("cluster_metadata_response_invalid")
            row[field] = sorted(members)
    return sorted(rows, key=_canonical_json)


def _compare_tables(resources, metadata, mappings, rows_by_node):
    tables = []
    differences = []
    all_rules = {_canonical_json(rule): rule for rows in rows_by_node.values() for rule in rows}
    for database, table in sorted(resources):
        name = (database, table)
        node_states = {}
        node_rules = {}
        for node, rows in rows_by_node.items():
            rules = [row for row in rows if row["database"] == database and row["table"] in ("", table)]
            backing = mappings[node].get(name)
            resource = metadata[node].get(name)
            exists = resource is not None
            node_states[node] = {
                "exists": exists,
                "rule_count": len(rules) if exists else None,
                "distributed_target": ".".join(backing) if backing else None,
                "object_type": _OBJECT_TYPES.get(resource["engine"], "table") if exists else None,
            }
            node_rules[node] = Counter(_canonical_json(rule) for rule in rules)
        differing_rules = []
        for rule_key in sorted(set().union(*node_rules.values())):
            counts = {node: rules[rule_key] for node, rules in node_rules.items()}
            if len(set(counts.values())) > 1:
                differing_rules.append({"rule": all_rules[rule_key], "node_counts": counts})
        presence_or_mapping_differs = len({
            (state["object_type"], state["distributed_target"]) for state in node_states.values()
        }) > 1
        if presence_or_mapping_differs or differing_rules:
            differences.append({
                "database": database, "table": table,
                "presence_or_mapping_differs": presence_or_mapping_differs,
                "rules": differing_rules,
            })
        verdict = "inconsistent" if presence_or_mapping_differs or differing_rules else "consistent"
        if not any(state["exists"] for state in node_states.values()):
            verdict = "not_found"
        entry = {"database": database, "table": table, "nodes": node_states, "verdict": verdict}
        if any(state["object_type"] in _OBJECT_TYPES.values() for state in node_states.values()):
            entry["view_base_tables_checked"] = False
        tables.append(entry)
    return tables, differences


def _row_policy_failure(exc: Exception) -> str:
    if isinstance(exc, HTTPError):
        body = read_http_error_body(exc, 16 * 1024)
        code, name = clickhouse_error_identity(body or "")
        if exc.code in (401, 403) or code in {"ck_497", "ck_516"} or name == "ACCESS_DENIED":
            return "row_policy_permission_denied"
        if code in {"ck_158", "ck_396"} or name in {"TOO_MANY_ROWS", "TOO_MANY_BYTES"}:
            return "row_policy_result_limit_exceeded"
    if isinstance(exc, QueryResponseTooLarge) or str(exc) == "cluster_metadata_result_limit_exceeded":
        return "row_policy_result_limit_exceeded"
    if str(exc) in {"row_policy_cluster_required", "row_policy_table_visibility_unproven"}:
        return str(exc)
    return _safe_reason(exc)


def project_row_policy_metadata(result: dict[str, Any]) -> dict[str, Any]:
    """Project only the audit fields used by the permission-assistance tool."""
    metadata = {
        key: result[key] for key in (
            "status", "verdict", "scope", "audit_id", "execution_identity", "target_tables",
            "expected_nodes", "observed_nodes", "cross_node_compared", "tables", "error_code",
            "node_errors", "missing_tables",
        ) if key in result
    }
    if result.get("status") != "success":
        return metadata

    def identity(rule: dict[str, Any]) -> tuple[str, str, str]:
        return rule["database"], rule["table"], rule["short_name"]

    filters = {}
    for node, rules in result["node_results"].items():
        node_filters: dict[tuple[str, str, str], Counter] = {}
        for rule in rules:
            node_filters.setdefault(identity(rule), Counter())[rule["select_filter"]] += 1
        filters[node] = node_filters

    def project(rule: dict[str, Any]) -> dict[str, Any]:
        projected = {key: rule[key] for key in (*_POLICY_FIELDS, "node") if key in rule and key != "select_filter"}
        clause = rule["select_filter"]
        rule_key = identity(rule)
        inventories = [rules.get(rule_key) for rules in filters.values()]
        projected["filter_summary"] = {
            **_filter_summary(clause),
            "same_on_all_nodes": all(inventory == inventories[0] for inventory in inventories),
        }
        return projected

    metadata["node_results"] = {
        node: [project(rule) for rule in rules] for node, rules in result["node_results"].items()
    }
    metadata["differences"] = [
        {
            **difference, "rules": [
                {"rule": project(item["rule"]), "node_counts": item["node_counts"]}
                for item in difference["rules"]
            ],
        }
        for difference in result["differences"]
    ]
    return metadata


def _filter_summary(clause: str | None) -> dict[str, Any]:
    def summary(kind: str, columns: list[str] | None = None) -> dict[str, Any]:
        return {"kind": kind, "columns": columns or []}

    if clause is None:
        return summary("none")
    try:
        expression = parse_one_sql(f"SELECT ({clause})", "clickhouse")
        if not isinstance(expression, exp.Select) or len(expression.expressions) != 1:
            return summary("unknown")
        predicate = expression.expressions[0]
        if not isinstance(predicate, exp.Paren):
            return summary("unknown")
        predicate = predicate.unnest()
        if isinstance(predicate, exp.Boolean):
            return summary("always_true" if predicate.this else "always_false")
        if isinstance(predicate, exp.Literal) and not predicate.is_string:
            if predicate.this in {"0", "1"}:
                return summary("always_true" if predicate.this == "1" else "always_false")
        names = {column.name for column in predicate.find_all(exp.Column)}
        if any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", name) for name in names):
            return summary("unknown")
        return summary("expression", sorted(names))
    except Exception:  # A vendor predicate can be valid even if the parser cannot classify it.
        return summary("unknown")

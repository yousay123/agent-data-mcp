"""Fixed-template caller-bound ClickHouse access inspection."""

from __future__ import annotations

import hashlib
import json
import re
import uuid
from collections import defaultdict, deque
from collections.abc import Callable
from typing import Any

from sqlglot import exp

from agent_data_mcp.access_audit_cluster import AuditCluster, AuditNode
from agent_data_mcp.config import Settings
from agent_data_mcp.db.declared_tables import is_qualified_table_name
from agent_data_mcp.db.sql_parser import parse_one_sql
from agent_data_mcp.db.query_executor import (
    ClickHouseJdbcTarget,
    execute_clickhouse_json,
    parse_clickhouse_jdbc_url,
)
from agent_data_mcp.models.contracts import CredentialRef

SUPPORTED_CK_VERSION = "23.8.9.1"
SUPPORTED_SCHEMA_COLUMNS = {
    "system.users": (
        "name",
        "id",
        "storage",
        "auth_type",
        "auth_params",
        "host_ip",
        "host_names",
        "host_names_regexp",
        "host_names_like",
        "default_roles_all",
        "default_roles_list",
        "default_roles_except",
        "grantees_any",
        "grantees_list",
        "grantees_except",
        "default_database",
    ),
    "system.grants": (
        "user_name",
        "role_name",
        "access_type",
        "database",
        "table",
        "column",
        "is_partial_revoke",
        "grant_option",
    ),
    "system.role_grants": (
        "user_name",
        "role_name",
        "granted_role_name",
        "granted_role_id",
        "granted_role_is_default",
        "with_admin_option",
    ),
}
_ACCOUNT = re.compile(r"^[A-Za-z0-9_.@-]{1,128}$")
_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_TABLE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$")
_SUBJECT_LIMIT = 100
_INSPECTION_TABLE_LIMIT = 50
_ROLE_PATH_LIMIT = 1000
_SYSTEM_TABLES_PROJECTION = ("database", "name", "engine", "engine_full")
_SELECT_ACCESS_TYPES = frozenset({"SELECT", "ALL"})


AuditFetch = Callable[[ClickHouseJdbcTarget, str, str, int, dict[str, str] | None], dict[str, Any]]
ClusterContext = tuple[AuditCluster, dict[str, tuple[str, int]]]
AccessSnapshot = dict[str, list[dict[str, Any]]]
AuditSnapshots = dict[str, AccessSnapshot]
SnapshotQuery = Callable[[str, tuple[str, ...]], list[dict[str, Any]]]


class UnsupportedGrantShape(RuntimeError):
    def __init__(self, subject_type: str, subject_name: str, evidence: dict[str, Any]) -> None:
        super().__init__("unsupported_grant_shape")
        self.subject = {
            "subject_type": subject_type,
            "subject_name": subject_name,
            "source_subject_type": evidence["source_subject_type"],
            "source_subject_name": evidence["source_subject_name"],
        }
        grant = evidence["grant"]
        self.resource = {
            key: value for key in ("database", "table")
            if isinstance(value := grant.get(key), str) and _IDENTIFIER.fullmatch(value)
        }


def _inspection_node_error(node: str, exc: Exception) -> dict[str, Any]:
    if isinstance(exc, UnsupportedGrantShape):
        return {"node": node, "reason": "unsupported_grant_shape", **exc.subject, **exc.resource}
    return {"node": node, "reason": _safe_reason(exc)}


class AccessInspectionAuditor:
    def __init__(
        self,
        settings: Settings,
        target: ClickHouseJdbcTarget,
        fetch: AuditFetch = execute_clickhouse_json,
    ) -> None:
        if not target.user or not target.password:
            raise ValueError("access audit caller credentials are incomplete")
        self.settings = settings
        self.target = target
        self.fetch = fetch

    @classmethod
    def from_credential(
        cls,
        settings: Settings,
        credential: CredentialRef,
        fetch: AuditFetch = execute_clickhouse_json,
    ) -> AccessInspectionAuditor:
        return cls(settings, parse_clickhouse_jdbc_url(credential.jdbc_url), fetch)

    def default_role_baseline(self) -> dict[str, Any]:
        snapshots, preflight, _ = self._snapshots()
        if snapshots is None:
            return preflight
        anomalies: list[dict[str, Any]] = []
        for node_id, rows_by_table in snapshots.items():
            for row in rows_by_table["system.users"]:
                if int(row.get("default_roles_all") or 0) == 0:
                    anomalies.append(
                        {
                            "node": node_id,
                            "name": str(row.get("name") or ""),
                            "default_roles_all": 0,
                        }
                    )
        result = dict(preflight)
        result.update(
            {
                "status": "success",
                "result_class": "success",
                "verdict": "partial" if anomalies else "consistent",
                "anomalies": sorted(anomalies, key=lambda item: (item["name"], item["node"])),
            }
        )
        return result

    def subjects_by_table(self, *, target_tables: list[str]) -> dict[str, Any]:
        """Resolve direct and inherited SELECT holders for explicit tables.

        The scope is either the configured cluster or the legacy entry point.
        """
        tables = sorted({_validate_table(value) for value in target_tables})
        if not tables or len(tables) > _INSPECTION_TABLE_LIMIT:
            raise ValueError("target_tables must contain 1..50 database.table names")
        snapshots, preflight, _ = self._snapshots()
        if snapshots is None:
            return _inspection_failure(preflight, "subjects_by_table", target_tables=tables)

        node_results: dict[str, list[dict[str, Any]]] = {}
        try:
            for node_id, snapshot in snapshots.items():
                node_results[node_id] = _subjects_for_tables(snapshot, tables)
        except RuntimeError as exc:
            failed = dict(preflight)
            failed.update(
                {
                    "status": "error",
                    "result_class": "inconclusive",
                    "verdict": "inconclusive",
                    "error_code": "access_inspection_incomplete",
                    "node_errors": [_inspection_node_error(node_id, exc)],
                }
            )
            return _inspection_failure(failed, "subjects_by_table", target_tables=tables)
        return _inspection_result(
            preflight,
            mode="subjects_by_table",
            node_results=node_results,
            max_rows=self.settings.access_audit_max_rows,
            target_tables=tables,
        )

    def resources_by_subject(
        self,
        *,
        target_accounts: list[str],
        target_roles: list[str],
    ) -> dict[str, Any]:
        """Resolve direct/inherited resources for explicit account/role names."""
        accounts = sorted({_validate_account(value) for value in target_accounts})
        roles = sorted({_validate_account(value) for value in target_roles})
        if not accounts and not roles:
            raise ValueError("target_accounts or target_roles must contain at least one subject")
        if len(accounts) + len(roles) > _SUBJECT_LIMIT:
            raise ValueError("target_accounts and target_roles may contain at most 100 subjects")

        snapshots, preflight, cluster = self._snapshots()
        if snapshots is None:
            return _inspection_failure(
                preflight,
                "resources_by_subject",
                target_accounts=accounts,
                target_roles=roles,
            )

        try:
            resources = sorted(
                {
                    (
                        str(item["grant"]["database"]),
                        str(item["grant"]["table"]),
                    )
                    for snapshot in snapshots.values()
                    for subject_type, names in (("account", accounts), ("role", roles))
                    for subject_name in names
                    for item in _effective_grant_evidence(snapshot, subject_type, subject_name)
                    if item["grant"].get("database") and item["grant"].get("table")
                    and isinstance(item["grant"]["database"], str)
                    and isinstance(item["grant"]["table"], str)
                }
            )
        except RuntimeError as exc:
            failed = dict(preflight)
            failed.update(
                {
                    "status": "error",
                    "result_class": "inconclusive",
                    "verdict": "inconclusive",
                    "error_code": "access_inspection_incomplete",
                    "node_errors": [_inspection_node_error("all", exc)],
                }
            )
            return _inspection_failure(
                failed,
                "resources_by_subject",
                target_accounts=accounts,
                target_roles=roles,
            )

        metadata, metadata_preflight = self._table_metadata_snapshots(resources, cluster)
        if metadata is None:
            merged = dict(preflight)
            merged.update(metadata_preflight)
            return _inspection_failure(
                merged,
                "resources_by_subject",
                target_accounts=accounts,
                target_roles=roles,
            )

        anomalies: list[dict[str, Any]] = []
        if cluster:
            anomalies = _resource_metadata_anomalies(resources, metadata)
            visibility_errors = _metadata_visibility_errors(anomalies, snapshots, self.target.user)
            if visibility_errors:
                failed = dict(preflight)
                failed.update(metadata_preflight)
                failed.update({
                    "status": "error",
                    "result_class": "inconclusive",
                    "verdict": "inconclusive",
                    "error_code": "access_inspection_metadata_incomplete",
                    "node_errors": visibility_errors,
                })
                return _inspection_failure(
                    failed, "resources_by_subject", target_accounts=accounts, target_roles=roles,
                )

        node_results: dict[str, list[dict[str, Any]]] = {}
        try:
            for node_id, snapshot in snapshots.items():
                node_results[node_id] = _resources_for_subjects(
                    snapshot,
                    metadata[node_id],
                    accounts,
                    roles,
                )
                if cluster:
                    _mark_missing_resources(node_results[node_id], anomalies, node_id)
        except RuntimeError as exc:
            failed = dict(preflight)
            failed.update(metadata_preflight)
            failed.update(
                {
                    "status": "error",
                    "result_class": "inconclusive",
                    "verdict": "inconclusive",
                    "error_code": "access_inspection_incomplete",
                    "node_errors": [_inspection_node_error(node_id, exc)],
                }
            )
            return _inspection_failure(
                failed,
                "resources_by_subject",
                target_accounts=accounts,
                target_roles=roles,
            )
        combined_preflight = dict(preflight)
        combined_preflight.update(metadata_preflight)
        return _inspection_result(
            combined_preflight,
            mode="resources_by_subject",
            node_results=node_results,
            max_rows=self.settings.access_audit_max_rows,
            fail_on_unclassified_resources=True,
            resource_metadata_anomalies=anomalies if cluster else None,
            target_accounts=accounts,
            target_roles=roles,
        )

    def table_access(
        self, *, accounts: list[str], tables: list[str]
    ) -> dict[str, dict[str, dict[str, Any]]]:
        """Default-role, full-table SELECT for explicit accounts and tables on every node."""
        accounts = list(dict.fromkeys(accounts))
        tables = list(dict.fromkeys(tables))
        if not 1 <= len(accounts) <= 50 or not 1 <= len(tables) <= _INSPECTION_TABLE_LIMIT:
            raise ValueError("invalid_table_access_scope")
        if not all(is_qualified_table_name(table) for table in tables):
            raise ValueError("invalid_table_access_scope")
        unknown = {table: {"access": "unknown", "missing": []} for table in tables}
        results = {account: dict(unknown) for account in accounts}
        if not self.settings.access_audit_cluster_nodes.strip():
            return results
        snapshots, _, context = self._cluster_snapshots()
        if snapshots is None or context is None:
            return results
        cluster, topology = context

        dependencies: dict[str, list[tuple[tuple[str, str], ...] | None]] = {
            table: [] for table in tables
        }
        try:
            for node in cluster.nodes.values():
                catalog = self._table_access_catalog(tables, cluster, node)
                for table in tables:
                    dependencies[table].append(_table_access_chain(table, catalog, cluster.name))
                cluster.assert_topology(self._query, topology, node)
            cluster.assert_topology(self._query, topology)
        except (RuntimeError, TypeError, ValueError, OSError, KeyError):
            return results

        for account in accounts:
            try:
                evidence = [
                    _default_select_evidence(snapshot, account) for snapshot in snapshots.values()
                ]
            except (RuntimeError, TypeError, ValueError, KeyError):
                continue
            for table, observed in dependencies.items():
                chain = observed[0]
                if chain is None or any(other != chain for other in observed):
                    continue
                names = [name for name, _engine in chain]
                decisions = [_node_table_access(grants, names) for grants in evidence]
                baseline = decisions[0]
                if all(other == baseline for other in decisions):
                    missing = [name for name, rights in baseline.items() if rights[0] != "full_table"]
                    results[account][table] = {
                        "access": "missing" if missing else "granted",
                        "missing": missing,
                    }
        return results

    def _table_access_catalog(
        self, tables: list[str], cluster: AuditCluster, node: AuditNode
    ) -> dict[str, dict[str, Any]]:
        catalog: dict[str, dict[str, Any]] = {}
        visited: set[str] = set()
        pending = set(tables)
        # Distributed chains are unusual. Unresolved targets and cycles are
        # classified as unknown, including chains beyond this bounded lookup.
        for _ in range(4):
            if not pending:
                break
            resources = ", ".join(
                f"('{database}', '{name}')" for database, name in
                (table.split(".", 1) for table in sorted(pending))
            )
            rows = cluster.query_rows(
                self._query, node,
                "SELECT database, name, engine, "
                "if(engine = 'Distributed', catalog.engine_full, '') AS engine_full "
                "FROM system.tables AS catalog "
                f"WHERE (database, name) IN ({resources}) ORDER BY database, name",
                _SYSTEM_TABLES_PROJECTION,
            )
            for row in rows:
                if not all(isinstance(row[key], str) and row[key] for key in ("database", "name", "engine")):
                    raise RuntimeError("cluster_metadata_response_invalid")
                key = f"{row['database']}.{row['name']}"
                if key not in pending or key in catalog or not isinstance(row["engine_full"], str):
                    raise RuntimeError("cluster_metadata_response_invalid")
                catalog[key] = row
            visited.update(pending)
            pending = {
                target for row in rows
                if (target := _table_access_target(row, cluster.name)) is not None
                and target not in visited
            }
        return catalog

    def _table_metadata_snapshots(
        self, resources: list[tuple[str, str]], cluster: ClusterContext | None,
    ) -> tuple[dict[str, list[dict[str, Any]]] | None, dict[str, Any]]:
        nodes = list(cluster[0].nodes) if cluster else ["single_endpoint"]
        metadata: dict[str, list[dict[str, Any]]] = {}
        fingerprints: dict[str, dict[str, str]] = {}
        errors: list[dict[str, Any]] = []
        for node_id in nodes:
            try:
                metadata[node_id], fingerprints[node_id] = self._table_metadata_for_node(
                    resources, node_id, cluster,
                )
                if cluster:
                    plan, topology = cluster
                    plan.assert_topology(self._query, topology, plan.nodes[node_id])
            except Exception as exc:  # noqa: BLE001 - missing metadata cannot prove absence
                errors.append({"node": node_id, "reason": _safe_reason(exc)})
        if cluster and not errors:
            try:
                cluster[0].assert_topology(self._query, cluster[1])
            except Exception as exc:  # noqa: BLE001
                errors.append({"node": "cluster", "reason": _safe_reason(exc)})
        if errors:
            return None, {
                "status": "error", "result_class": "inconclusive", "verdict": "inconclusive",
                "error_code": "access_inspection_metadata_incomplete", "node_errors": errors,
            }
        if len({value["system_tables_schema_fingerprint"] for value in fingerprints.values()}) != 1:
            return None, {
                "status": "error", "result_class": "inconclusive", "verdict": "inconclusive",
                "error_code": "access_inspection_metadata_incomplete",
                "node_errors": [{"node": "cluster", "reason": "cluster_schema_mismatch"}],
            }
        combined = dict(next(iter(fingerprints.values())))
        if cluster:
            for key in ("system_tables_metadata_fingerprint", "system_tables_distributed_fingerprint"):
                material = {node: value[key] for node, value in fingerprints.items()}
                combined[key] = hashlib.sha256(_canonical_json(material).encode()).hexdigest()
        return metadata, {"system_tables_projection": list(_SYSTEM_TABLES_PROJECTION), **combined}

    def _table_metadata_for_node(
        self, resources: list[tuple[str, str]], node_id: str, cluster: ClusterContext | None,
    ) -> tuple[list[dict[str, Any]], dict[str, str]]:
        def query(sql: str, columns: tuple[str, ...]) -> list[dict[str, Any]]:
            if cluster:
                plan = cluster[0]
                return plan.query_rows(self._query, plan.nodes[node_id], sql, columns)
            return self._query(self.target, sql)

        resource_set = set(resources)
        schema_columns = ("database", "table", "name", "type")
        if cluster:
            schema_columns += ("position",)
        schema_rows = query(
            f"SELECT {', '.join(schema_columns)} FROM system.columns "
            "WHERE database = 'system' AND table = 'tables' "
            "AND name IN ('database', 'name', 'engine', 'engine_full') "
            "ORDER BY position",
            schema_columns,
        )
        if cluster:
            schema_rows.sort(key=lambda row: int(row["position"]))
        names = tuple(str(row.get("name") or "") for row in schema_rows)
        if names != _SYSTEM_TABLES_PROJECTION:
            raise RuntimeError("unsupported_schema:system.tables_projection")
        projection_fingerprint = _schema_fingerprint(schema_rows)
        if resources:
            resource_literals = ", ".join(
                f"({_quote_literal(database)}, {_quote_literal(table)})"
                for database, table in resources
            )
            scoped_rows = query(
                "SELECT database, name, engine, engine_full FROM system.tables "
                f"WHERE (database, name) IN ({resource_literals}) "
                "ORDER BY database, name",
                _SYSTEM_TABLES_PROJECTION,
            )
        else:
            scoped_rows = []
        distributed_rows = (
            query(
                "SELECT database, name, engine, engine_full FROM system.tables "
                "WHERE engine = 'Distributed' ORDER BY database, name",
                _SYSTEM_TABLES_PROJECTION,
            )
            if resource_set
            else []
        )
        if cluster:
            _validate_cluster_table_rows(resource_set, scoped_rows, distributed_rows)
        target_rows = [
            row
            for row in scoped_rows
            if (
                str(row.get("database") or ""),
                str(row.get("name") or ""),
            )
            in resource_set
        ]
        relevant_distributed_rows = []
        for row in distributed_rows:
            source = (
                str(row.get("database") or ""),
                str(row.get("name") or ""),
            )
            target_table = _parse_distributed_target(str(row.get("engine_full") or ""))
            if source in resource_set or target_table in resource_set:
                relevant_distributed_rows.append(row)
        rows = list(
            {
                (
                    str(row.get("database") or ""),
                    str(row.get("name") or ""),
                ): row
                for row in [*relevant_distributed_rows, *target_rows]
            }.values()
        )
        return rows, {
            "system_tables_schema_fingerprint": projection_fingerprint,
            "system_tables_metadata_fingerprint": hashlib.sha256(_canonical_json(rows).encode()).hexdigest(),
            "system_tables_distributed_fingerprint": hashlib.sha256(_canonical_json(distributed_rows).encode()).hexdigest(),
        }

    def _snapshots(self) -> tuple[AuditSnapshots | None, dict[str, Any], ClusterContext | None]:
        if self.settings.access_audit_cluster_nodes.strip():
            return self._cluster_snapshots()
        snapshots, preflight = self._entry_snapshot()
        return snapshots, preflight, None

    def _cluster_snapshots(self) -> tuple[AuditSnapshots | None, dict[str, Any], ClusterContext | None]:
        snapshots: AuditSnapshots = {}
        base = {
            "audit_id": f"access_audit_{uuid.uuid4().hex}",
            "scope": "configured_cluster",
            "scope_notice": "已配置集群的节点元数据视角，按本次已验证节点集合判断",
            "cross_node_compared": False,
            "expected_nodes": [],
            "observed_nodes": [],
            "ck_version": None,
            "schema_fingerprint": None,
            "execution_identity": "caller_bound",
        }
        errors: list[dict[str, Any]] = []
        try:
            cluster = AuditCluster.from_config(
                self.settings.access_audit_cluster_nodes, self.target, self.settings.access_audit_max_rows,
            )
            base["expected_nodes"] = list(cluster.nodes)
            topology = cluster.topology(self._query)
        except Exception as exc:  # noqa: BLE001
            errors.append({"node": "cluster", "reason": _safe_reason(exc)})
        else:
            fingerprints: dict[str, str] = {}
            for node_id, node in cluster.nodes.items():
                try:
                    cluster.assert_topology(self._query, topology, node)

                    def query(sql: str, columns: tuple[str, ...]) -> list[dict[str, Any]]:
                        return cluster.query_rows(self._query, node, sql, columns)

                    version_rows = query("SELECT version() AS version", ("version",))
                    if len(version_rows) != 1 or version_rows[0].get("version") != SUPPORTED_CK_VERSION:
                        raise RuntimeError("cluster_version_mismatch")
                    fingerprints[node_id] = _access_schema_fingerprint(query, verify_position=True)
                    snapshot = _access_snapshot(query)
                    cluster.assert_topology(self._query, topology, node)
                    snapshots[node_id] = snapshot
                except Exception as exc:  # noqa: BLE001
                    errors.append({"node": node_id, "reason": _safe_reason(exc)})
            base["observed_nodes"] = sorted(snapshots)
            if not errors and len(set(fingerprints.values())) != 1:
                errors.append({"node": "cluster", "reason": "cluster_schema_mismatch"})
            if not errors:
                try:
                    cluster.assert_topology(self._query, topology)
                except Exception as exc:  # noqa: BLE001
                    errors.append({"node": "cluster", "reason": _safe_reason(exc)})
            if not errors:
                base.update({
                    "cross_node_compared": len(snapshots) > 1,
                    "ck_version": SUPPORTED_CK_VERSION,
                    "schema_fingerprint": next(iter(fingerprints.values())),
                })
                return snapshots, base, (cluster, topology)
        base.update({
            "status": "error",
            "result_class": "inconclusive",
            "verdict": "inconclusive",
            "error_code": "access_audit_incomplete",
            "node_errors": errors,
            "differences": [],
        })
        return None, base, None

    def _entry_snapshot(
        self,
    ) -> tuple[dict[str, dict[str, list[dict[str, Any]]]] | None, dict[str, Any]]:
        node_id = "single_endpoint"
        snapshots: dict[str, dict[str, list[dict[str, Any]]]] = {}
        version: str | None = None
        fingerprint: str | None = None
        errors: list[dict[str, str]] = []

        try:
            version_rows = self._query(self.target, "SELECT version() AS version")
            version = str(version_rows[0]["version"])
            if version != SUPPORTED_CK_VERSION:
                raise RuntimeError(f"unsupported_version:{version}")

            def query(sql: str, _columns: tuple[str, ...]) -> list[dict[str, Any]]:
                return self._query(self.target, sql)

            fingerprint = _access_schema_fingerprint(query)
            snapshots[node_id] = _access_snapshot(query)
        except Exception as exc:  # noqa: BLE001 - incomplete entry-point view invalidates proof
            errors.append({"node": node_id, "reason": _safe_reason(exc)})

        base = {
            "audit_id": f"access_audit_{uuid.uuid4().hex}",
            "scope": "single_endpoint",
            "scope_notice": "入口节点视角，不等于集群全局事实",
            "cross_node_compared": False,
            "expected_nodes": [node_id],
            "observed_nodes": sorted(snapshots),
            "ck_version": version,
            "schema_fingerprint": fingerprint,
            "execution_identity": "caller_bound",
        }
        if errors or node_id not in snapshots:
            base.update(
                {
                    "status": "error",
                    "result_class": "inconclusive",
                    "verdict": "inconclusive",
                    "error_code": "access_audit_incomplete",
                    "node_errors": errors,
                    "differences": [],
                }
            )
            return None, base
        return snapshots, base

    def _query(self, target: ClickHouseJdbcTarget, sql: str) -> list[dict[str, Any]]:
        payload = self.fetch(
            target,
            sql,
            f"access_audit_{uuid.uuid4().hex}",
            self.settings.query_timeout_seconds,
            {
                "max_execution_time": str(self.settings.query_timeout_seconds),
                "max_result_rows": str(self.settings.access_audit_max_rows),
                "result_overflow_mode": "throw",
            },
        )
        data = payload.get("data")
        if not isinstance(data, list):
            raise TypeError("invalid_clickhouse_response")
        if not all(isinstance(row, dict) for row in data):
            raise TypeError("invalid_clickhouse_row")
        return data


def _access_schema_fingerprint(query: SnapshotQuery, *, verify_position: bool = False) -> str:
    columns = ("database", "table", "name", "type")
    if verify_position:
        columns += ("position",)
    schema_rows = query(
        f"SELECT {', '.join(columns)} FROM system.columns "
        "WHERE database = 'system' AND table IN ('users', 'grants', 'role_grants') "
        "ORDER BY table, position",
        columns,
    )
    if verify_position:
        schema_rows.sort(key=lambda row: (row["table"], int(row["position"])))
    _validate_schema(schema_rows)
    return _schema_fingerprint(schema_rows)


def _access_snapshot(query: SnapshotQuery) -> AccessSnapshot:
    projections = {
        "system.users": ("name", "default_roles_all", "default_roles_list", "default_roles_except"),
        "system.grants": SUPPORTED_SCHEMA_COLUMNS["system.grants"],
        "system.role_grants": SUPPORTED_SCHEMA_COLUMNS["system.role_grants"],
    }
    return {
        table: query(f"SELECT {', '.join(columns)} FROM {table}", columns)
        for table, columns in projections.items()
    }


def _validate_account(value: str) -> str:
    cleaned = str(value).strip()
    if not _ACCOUNT.fullmatch(cleaned):
        raise ValueError(f"invalid target account: {cleaned!r}")
    return cleaned


def _validate_table(value: str) -> str:
    cleaned = str(value).strip()
    if not _TABLE.fullmatch(cleaned):
        raise ValueError(f"invalid target table: {cleaned!r}")
    return cleaned


def _validate_schema(rows: list[dict[str, Any]]) -> None:
    actual: dict[str, list[str]] = {name: [] for name in SUPPORTED_SCHEMA_COLUMNS}
    for row in rows:
        full_name = f"{row.get('database')}.{row.get('table')}"
        if full_name in actual:
            actual[full_name].append(str(row.get("name") or ""))
    mismatches = [
        name
        for name, expected in SUPPORTED_SCHEMA_COLUMNS.items()
        if tuple(actual[name]) != expected
    ]
    if mismatches:
        raise RuntimeError("unsupported_schema:" + ",".join(mismatches))


def _schema_fingerprint(rows: list[dict[str, Any]]) -> str:
    material = [
        [row.get("database"), row.get("table"), row.get("name"), row.get("type")] for row in rows
    ]
    encoded = json.dumps(material, ensure_ascii=False, separators=(",", ":"), sort_keys=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _canonical_value(value: Any) -> Any:
    if isinstance(value, list):
        items = [_canonical_value(item) for item in value]
        return sorted(
            items,
            key=lambda item: json.dumps(
                item, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ),
        )
    if isinstance(value, dict):
        return {key: _canonical_value(value[key]) for key in sorted(value)}
    return value


def _inspection_failure(preflight: dict[str, Any], mode: str, **scope: Any) -> dict[str, Any]:
    result = dict(preflight)
    result.update({"mode": mode, **scope, "results": [], "node_results": {}})
    return result


def _inspection_result(
    preflight: dict[str, Any],
    *,
    mode: str,
    node_results: dict[str, list[dict[str, Any]]],
    max_rows: int,
    fail_on_unclassified_resources: bool = False,
    resource_metadata_anomalies: list[dict[str, Any]] | None = None,
    **scope: Any,
) -> dict[str, Any]:
    cluster = preflight.get("scope") == "configured_cluster"
    # Preserve nested array order (notably inherited role paths) when claiming
    # byte-equivalent node records. Only row ordering is immaterial.
    record_key = _ordered_record_json if cluster else _canonical_json
    normalized = {node: sorted(rows, key=record_key) for node, rows in node_results.items()}
    if cluster:
        expected = preflight.get("expected_nodes", [])
        observed = preflight.get("observed_nodes", [])
        if (
            not normalized or set(expected) != set(observed) or set(expected) != set(normalized)
            or len(expected) != len(observed) or len(expected) != len(normalized)
        ):
            return {
                **preflight, "status": "error", "result_class": "inconclusive", "verdict": "inconclusive",
                "error_code": "access_audit_incomplete", "mode": mode, **scope,
                "results": [], "node_results": {}, "differences": [],
                "node_errors": [{"node": "cluster", "reason": "cluster_topology_mismatch"}],
            }
    overflow_nodes = sorted(node for node, rows in normalized.items() if len(rows) > max_rows)
    if overflow_nodes:
        result = dict(preflight)
        result.update(
            {
                "status": "error",
                "result_class": "inconclusive",
                "verdict": "inconclusive",
                "error_code": "access_inspection_result_limit_exceeded",
                "mode": mode,
                **scope,
                "results": [],
                "node_results": {},
                "differences": [],
                "node_errors": [
                    {"node": node, "reason": "result_limit_exceeded"} for node in overflow_nodes
                ],
            }
        )
        return result
    unclassified_nodes = sorted(
        node
        for node, rows in normalized.items()
        if any(
            row.get("record_type") == "grant" and row.get("resource_kind") == "unclassified"
            for row in rows
        )
    )
    if fail_on_unclassified_resources and unclassified_nodes:
        inconclusive_subjects = sorted(
            {
                (str(row["subject_type"]), str(row["subject_name"]))
                for rows in normalized.values()
                for row in rows
                if row.get("record_type") == "grant" and row.get("resource_kind") == "unclassified"
            }
        )
        result = dict(preflight)
        result.update(
            {
                "status": "error",
                "result_class": "inconclusive",
                "verdict": "inconclusive",
                "error_code": "resource_metadata_incomplete",
                "mode": mode,
                **scope,
                "results": [],
                "node_results": normalized,
                "differences": [],
                "inconclusive_subjects": [
                    {"subject_type": subject_type, "subject_name": subject_name}
                    for subject_type, subject_name in inconclusive_subjects
                ],
                "node_errors": [
                    {"node": node, "reason": "resource_metadata_incomplete"}
                    for node in unclassified_nodes
                ],
            }
        )
        return result
    has_column_grants = any(
        row.get("has_column_grants") is True for rows in normalized.values() for row in rows
    )
    encoded_by_node = {node: record_key(rows) for node, rows in normalized.items()}
    consistent = len(set(encoded_by_node.values())) == 1
    differences: list[dict[str, Any]] = []
    if not consistent:
        by_row: dict[str, tuple[dict[str, Any], set[str]]] = {}
        for node, rows in normalized.items():
            for row in rows:
                encoded = record_key(row)
                if encoded not in by_row:
                    by_row[encoded] = (row, set())
                by_row[encoded][1].add(node)
        all_nodes = set(normalized)
        differences = [
            {
                "item": row,
                "present_on": sorted(present_on),
                "missing_on": sorted(all_nodes - present_on),
            }
            for row, present_on in by_row.values()
            if present_on != all_nodes
        ]
        differences.sort(key=record_key)

    result = dict(preflight)
    result.update(
        {
            "status": "success",
            "result_class": "success",
            "verdict": "consistent" if consistent and not resource_metadata_anomalies else "partial",
            "has_column_grants": has_column_grants,
            "mode": mode,
            **scope,
            "results": next(iter(normalized.values())) if consistent and normalized else [],
            "node_results": normalized,
            "differences": differences,
        }
    )
    if cluster and consistent:
        representative = min(normalized)
        # Access-holder lookups consume results; inventory consumers read the
        # union of node_results. Keep the one authoritative copy for each tool.
        if mode == "subjects_by_table":
            result["node_results"] = {representative: []}
            result["node_results_omitted"] = "see_results"
        elif mode == "resources_by_subject":
            result["node_results"] = {representative: normalized[representative]}
            result["results"] = []
            result["results_omitted"] = "see_node_results"
        result["identical_nodes"] = sorted(normalized)
        result["node_fingerprints"] = {
            node: hashlib.sha256(encoded.encode("utf-8")).hexdigest()
            for node, encoded in sorted(encoded_by_node.items())
        }
    if resource_metadata_anomalies is not None:
        result["resource_metadata_anomalies"] = resource_metadata_anomalies
    return result


def _subjects_for_tables(
    snapshot: dict[str, list[dict[str, Any]]], tables: list[str]
) -> list[dict[str, Any]]:
    users = {str(row.get("name")) for row in snapshot["system.users"] if row.get("name")}
    users.update(
        str(row.get("user_name"))
        for row in snapshot["system.grants"] + snapshot["system.role_grants"]
        if row.get("user_name")
    )
    roles = {
        str(value)
        for row in snapshot["system.grants"] + snapshot["system.role_grants"]
        for value in (row.get("role_name"), row.get("granted_role_name"))
        if value
    }
    results: list[dict[str, Any]] = []
    for subject_type, names in (("account", sorted(users)), ("role", sorted(roles))):
        for subject_name in names:
            grants = _effective_grant_evidence(snapshot, subject_type, subject_name)
            for table_name in tables:
                database, table = table_name.split(".", maxsplit=1)
                matched = [
                    item
                    for item in grants
                    if str(item["grant"].get("access_type") or "").upper() in _SELECT_ACCESS_TYPES
                    and _grant_matches_table(item["grant"], database, table)
                ]
                if not matched:
                    continue
                for item in matched:
                    _validate_grant_shape(item, subject_type, subject_name)
                permission = _table_permission(matched)
                delegable_broad, delegable_columns, _ = _select_rights(matched, grant_option=True)
                role_paths = sorted(
                    {" -> ".join(item["role_path"]) for item in matched if item["role_path"]}
                )
                results.append(
                    {
                        "target_table": table_name,
                        "subject_type": subject_type,
                        "subject_name": subject_name,
                        **permission,
                        "role_held": bool(role_paths),
                        "active_by_default": _active_by_default(matched, subject_type),
                        "source_scopes": sorted({_grant_scope(item["grant"]) for item in matched}),
                        "role_paths": role_paths,
                        "grant_option": delegable_broad or bool(delegable_columns),
                    }
                )
    return results


def _resources_for_subjects(
    snapshot: dict[str, list[dict[str, Any]]],
    metadata_rows: list[dict[str, Any]],
    accounts: list[str],
    roles: list[str],
) -> list[dict[str, Any]]:
    classifications, unresolved_mappings = _resource_classifications(metadata_rows)
    known_accounts = {str(row.get("name")) for row in snapshot["system.users"] if row.get("name")}
    known_roles = {
        str(value)
        for row in snapshot["system.grants"] + snapshot["system.role_grants"]
        for value in (row.get("role_name"), row.get("granted_role_name"))
        if value
    }
    results: list[dict[str, Any]] = [
        {
            "record_type": "subject_presence",
            "subject_type": "account",
            "subject_name": name,
            "subject_exists": name in known_accounts,
        }
        for name in accounts
    ]
    results.extend(
        {
            "record_type": "subject_presence",
            "subject_type": "role",
            "subject_name": name,
            # Empty roles are not represented by the three fixed access views;
            # do not turn absence of evidence into a false non-existence claim.
            "subject_exists": True if name in known_roles else None,
        }
        for name in roles
    )
    results.extend(_role_membership_records(snapshot, roles))
    for subject_type, names in (("account", accounts), ("role", roles)):
        for subject_name in names:
            evidence = _effective_grant_evidence(snapshot, subject_type, subject_name)
            for item in evidence:
                grant = item["grant"]
                _validate_grant_shape(item, subject_type, subject_name)
                database = grant.get("database")
                table = grant.get("table")
                if database is None:
                    resource_kind = "global"
                elif table is None:
                    resource_kind = "database"
                else:
                    resource_key = (str(database), str(table))
                    if resource_key in unresolved_mappings:
                        raise RuntimeError("distributed_mapping_unresolved")
                    # ClickHouse may retain grants for objects that no longer exist.
                    # Preserve that evidence instead of conflating a missing metadata
                    # row with an unparseable Distributed engine expression.
                    resource_kind = classifications.get(resource_key, "unclassified")
                results.append(
                    {
                        "record_type": "grant",
                        "subject_type": subject_type,
                        "subject_name": subject_name,
                        "access_type": grant.get("access_type"),
                        "database": database,
                        "table": table,
                        "is_partial_revoke": int(grant.get("is_partial_revoke") or 0),
                        "grant_option": int(grant.get("grant_option") or 0),
                        "resource_kind": resource_kind,
                        "source_subject_type": item["source_subject_type"],
                        "source_subject_name": item["source_subject_name"],
                        "role_path": item["role_path"],
                        "active_by_default": item["active_by_default"],
                        "has_column_grants": grant["column"] is not None,
                        **({"column": grant["column"]} if grant["column"] is not None else {}),
                    }
                )
            explicit_tables = {
                (grant["database"], grant["table"])
                for item in evidence if (grant := item["grant"])["table"] is not None
                and grant["access_type"] in _SELECT_ACCESS_TYPES
            }
            for database, table in sorted(explicit_tables & classifications.keys()):
                matched = [
                    item for item in evidence if item["grant"]["access_type"] in _SELECT_ACCESS_TYPES
                    and _grant_matches_table(item["grant"], database, table)
                ]
                results.append({
                    "record_type": "effective_table_access",
                    "subject_type": subject_type,
                    "subject_name": subject_name,
                    "database": database,
                    "table": table,
                    "resource_kind": classifications[(database, table)],
                    **_table_permission(matched),
                })
    unique = {_canonical_json(row): row for row in results}
    return list(unique.values())


def _validate_cluster_table_rows(
    resources: set[tuple[str, str]], scoped_rows: list[dict[str, Any]], distributed_rows: list[dict[str, Any]],
) -> None:
    def indexed(rows: list[dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
        result = {}
        for row in rows:
            if (
                any(not isinstance(row.get(key), str) for key in _SYSTEM_TABLES_PROJECTION)
                or not row["database"] or not row["name"] or not row["engine"]
            ):
                raise RuntimeError("cluster_metadata_response_invalid")
            key = (row["database"], row["name"])
            if key in result:
                raise RuntimeError("cluster_metadata_response_invalid")
            result[key] = row
        return result

    scoped, distributed = indexed(scoped_rows), indexed(distributed_rows)
    if not set(scoped).issubset(resources) or any(row["engine"] != "Distributed" for row in distributed.values()):
        raise RuntimeError("cluster_metadata_response_invalid")
    # The two fixed queries must agree for the requested Distributed tables.
    # Disagreement is a changing catalog, not proof of absence.
    if {key: row for key, row in distributed.items() if key in resources} != {
        key: row for key, row in scoped.items() if row["engine"] == "Distributed"
    }:
        raise RuntimeError("cluster_metadata_changed")


def _resource_metadata_anomalies(
    resources: list[tuple[str, str]], metadata: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    present = {
        node: {(row.get("database"), row.get("name")) for row in rows}
        for node, rows in metadata.items()
    }
    anomalies = []
    for database, table in resources:
        existing = sorted(node for node, tables in present.items() if (database, table) in tables)
        missing = sorted(set(present) - set(existing))
        if missing:
            anomalies.append({
                "database": database, "table": table,
                "kind": "partial_presence" if existing else "orphan_grant",
                "present_on": existing, "missing_on": missing,
            })
    return anomalies


def _metadata_visibility_errors(
    anomalies: list[dict[str, Any]], snapshots: dict[str, dict[str, list[dict[str, Any]]]], caller: str,
) -> list[dict[str, Any]]:
    # system.tables is privilege-filtered. An absent row is proof only when the
    # caller has visible access to that resource. Use the actual caller's active
    # grant evidence and fail closed for an ambiguous partial revoke.
    errors = []
    for node in sorted({node for item in anomalies for node in item["missing_on"]}):
        try:
            evidence = _effective_grant_evidence(snapshots[node], "account", caller)
            active = [item for item in evidence if not item["role_path"] or item["active_by_default"] is True]
            for item in active:
                _validate_grant_shape(item, "account", caller)
            for anomaly in anomalies:
                if node not in anomaly["missing_on"]:
                    continue
                grants = [
                    item["grant"] for item in active
                    if _grant_matches_table(item["grant"], anomaly["database"], anomaly["table"])
                ]
                visibility = [grant for grant in grants if grant["access_type"] in {"ALL", "SHOW", "SHOW TABLES", "SELECT"}]
                positive = any(not int(grant["is_partial_revoke"]) and grant["column"] is None for grant in visibility)
                revoked = any(
                    int(grant["is_partial_revoke"]) and not int(grant["grant_option"])
                    and grant["access_type"] in {"ALL", "SHOW", "SHOW DATABASES", "SHOW TABLES", "SHOW COLUMNS", "SELECT"}
                    for grant in grants
                )
                if not positive or revoked:
                    errors.append({
                        "node": node, "reason": "resource_visibility_unproven",
                        "database": anomaly["database"], "table": anomaly["table"],
                    })
                    break
        except (RuntimeError, TypeError, ValueError, KeyError) as exc:
            errors.append(_inspection_node_error(node, exc))
    return errors


def _mark_missing_resources(rows: list[dict[str, Any]], anomalies: list[dict[str, Any]], node: str) -> None:
    missing = {(item["database"], item["table"]): item["kind"] for item in anomalies if node in item["missing_on"]}
    for row in rows:
        if row.get("record_type") == "grant" and row.get("resource_kind") == "unclassified":
            kind = missing.get((row.get("database"), row.get("table")))
            if kind:
                row["resource_kind"] = "orphan" if kind == "orphan_grant" else "missing_on_node"


def _role_membership_records(
    snapshot: dict[str, list[dict[str, Any]]], roles: list[str]
) -> list[dict[str, Any]]:
    if not roles:
        return []
    role_set = set(roles)
    accounts = {
        str(value)
        for value in (
            *[row.get("name") for row in snapshot["system.users"]],
            *[row.get("user_name") for row in snapshot["system.role_grants"]],
        )
        if value
    }
    records: list[dict[str, Any]] = []
    for account in sorted(accounts):
        for membership in _reachable_roles(snapshot["system.role_grants"], "account", account):
            role_name = str(membership["subject_name"])
            if role_name not in role_set:
                continue
            path = list(membership["role_path"])
            records.append(
                {
                    "record_type": "role_member",
                    "subject_type": "role",
                    "subject_name": role_name,
                    "member_account": account,
                    "membership_type": "direct" if len(path) == 1 else "inherited",
                    "role_path": path,
                    "active_by_default": membership["active_by_default"],
                }
            )
    return records


def _default_select_evidence(snapshot: AccessSnapshot, account: str) -> list[dict[str, Any]]:
    if sum(row.get("name") == account for row in snapshot["system.users"]) != 1:
        raise RuntimeError("account_not_verified_on_node")
    evidence = [
        item for item in _effective_grant_evidence(snapshot, "account", account, default_only=True)
        if item["grant"].get("access_type") in _SELECT_ACCESS_TYPES
    ]
    for item in evidence:
        _validate_grant_shape(item, "account", account)
    return evidence


def _node_table_access(
    evidence: list[dict[str, Any]], tables: list[str]
) -> dict[str, tuple[str, list[str], list[str]]]:
    result = {}
    for qualified in tables:
        database, table = qualified.split(".", 1)
        grants = [
            item for item in evidence if _grant_matches_table(item["grant"], database, table)
        ]
        rights = _table_permission(grants)
        result[qualified] = (
            rights["permission_class"], rights["granted_columns"], rights["excluded_columns"],
        )
    return result


def _table_access_target(row: dict[str, Any], cluster: str) -> str | None:
    if row["engine"] != "Distributed":
        return None
    args = _distributed_arguments(row["engine_full"])
    if len(args) < 3 or not all(
        (isinstance(arg, exp.Literal) and arg.is_string)
        or (isinstance(arg, exp.Column) and not arg.table)
        for arg in args[:3]
    ):
        return None
    name = f"{args[1].name}.{args[2].name}"
    if args[0].name != cluster or not is_qualified_table_name(name):
        return None
    return name


def _table_access_chain(
    root: str, catalog: dict[str, dict[str, Any]], cluster: str
) -> tuple[tuple[str, str], ...] | None:
    chain = []
    seen = set()
    target = root
    while target in catalog and target not in seen:
        row = catalog[target]
        chain.append((target, row["engine"]))
        seen.add(target)
        if row["engine"] != "Distributed":
            return tuple(chain)
        target = _table_access_target(row, cluster)
        if target is None:
            break
    return None


def _effective_grant_evidence(
    snapshot: AccessSnapshot, subject_type: str, subject_name: str, *, default_only: bool = False
) -> list[dict[str, Any]]:
    principals: list[dict[str, Any]] = [
        {
            "subject_type": subject_type,
            "subject_name": subject_name,
            "role_path": [],
            "active_by_default": None,
        }
    ]
    principals.extend(
        _reachable_roles(snapshot["system.role_grants"], subject_type, subject_name, default_only=default_only)
    )
    evidence: list[dict[str, Any]] = []
    for principal in principals:
        for grant in snapshot["system.grants"]:
            matched = (
                principal["subject_type"] == "account"
                and grant.get("user_name") == principal["subject_name"]
            ) or (
                principal["subject_type"] == "role"
                and grant.get("role_name") == principal["subject_name"]
            )
            if not matched:
                continue
            evidence.append(
                {
                    "grant": grant,
                    "source_subject_type": principal["subject_type"],
                    "source_subject_name": principal["subject_name"],
                    "role_path": principal["role_path"],
                    "active_by_default": principal["active_by_default"],
                }
            )
    return evidence


def _reachable_roles(
    role_grants: list[dict[str, Any]], subject_type: str, subject_name: str, *, default_only: bool = False
) -> list[dict[str, Any]]:
    queue: deque[tuple[str, list[str], bool | None]] = deque()
    for row in role_grants:
        source_matches = (subject_type == "account" and row.get("user_name") == subject_name) or (
            subject_type == "role" and row.get("role_name") == subject_name
        )
        granted = row.get("granted_role_name")
        if source_matches and granted:
            is_default = row.get("granted_role_is_default")
            if default_only and is_default not in (0, 1, "0", "1"):
                raise RuntimeError("unknown_default_role")
            active = (
                bool(int(is_default or 0))
                if subject_type == "account"
                else None
            )
            if not default_only or active is True:
                queue.append((str(granted), [str(granted)], active))

    discovered: dict[tuple[str, tuple[str, ...]], dict[str, Any]] = {}
    traversed = 0
    while queue:
        role, path, active = queue.popleft()
        traversed += 1
        if traversed > _ROLE_PATH_LIMIT:
            raise RuntimeError("role_closure_overflow")
        key = (role, tuple(path))
        discovered[key] = {
            "subject_type": "role",
            "subject_name": role,
            "role_path": path,
            "active_by_default": active,
        }
        for row in role_grants:
            granted = row.get("granted_role_name")
            if row.get("role_name") != role or not granted:
                continue
            next_role = str(granted)
            if next_role in path or (subject_type == "role" and next_role == subject_name):
                continue
            queue.append((next_role, [*path, next_role], active))
    return list(discovered.values())


def _grant_matches_table(grant: dict[str, Any], database: str, table: str) -> bool:
    grant_database = grant.get("database")
    grant_table = grant.get("table")
    if grant_database is None:
        return True
    if str(grant_database) != database:
        return False
    return grant_table is None or str(grant_table) == table


def _grant_scope(grant: dict[str, Any]) -> str:
    if grant.get("database") is None:
        return "global"
    if grant.get("table") is None:
        return "database"
    if grant.get("column") is not None:
        return "column"
    return "table"


def _validate_grant_shape(evidence: dict[str, Any], subject_type: str, subject_name: str) -> None:
    grant = evidence["grant"]
    database, table, column = (grant.get(key) for key in ("database", "table", "column"))
    if (
        any(key not in grant for key in SUPPORTED_SCHEMA_COLUMNS["system.grants"])
        or any(value is not None and (not isinstance(value, str) or not value or not value.isprintable())
               for value in (database, table, column))
        or (table is not None and database is None)
        or (column is not None and table is None)
        or bool(grant.get("user_name")) == bool(grant.get("role_name"))
        or grant.get("is_partial_revoke") not in (0, 1, "0", "1")
        or grant.get("grant_option") not in (0, 1, "0", "1")
        or not isinstance(grant.get("access_type"), str)
        or not re.fullmatch(r"[A-Z][A-Z_0-9 ]*", grant["access_type"])
        or (column is not None and grant["access_type"] == "ALL")
    ):
        raise UnsupportedGrantShape(subject_type, subject_name, evidence)


def _select_rights(
    evidence: list[dict[str, Any]], *, grant_option: bool = False
) -> tuple[bool, set[str], set[str]]:
    # Evaluate each independent principal before taking the union of rights.
    # A narrower scope overrides its inherited broad right. At the same
    # scope a revoke wins. One role's revoke does not erase another grant.
    by_principal: dict[tuple[str, str, tuple[str, ...]], list[dict[str, Any]]] = defaultdict(list)
    for item in evidence:
        principal = (item["source_subject_type"], item["source_subject_name"], tuple(item["role_path"]))
        by_principal[principal].append(item["grant"])

    included: set[str] = set()
    exclusions: set[str] | None = None
    for rows in by_principal.values():
        broad_scope = [[], [], []]
        column_scope: dict[str, list[bool]] = defaultdict(list)
        for grant in rows:
            positive = int(grant["is_partial_revoke"]) == 0
            delegable = int(grant["grant_option"]) == 1
            if grant_option and positive and not delegable:
                continue
            if not grant_option and not positive and delegable:
                continue
            if grant["column"] is None:
                level = int(grant["database"] is not None) + int(grant["table"] is not None)
                broad_scope[level].append(positive)
            else:
                column_scope[grant["column"]].append(positive)
        broad = all(next((states for states in reversed(broad_scope) if states), [False]))
        included.update(column for column, states in column_scope.items() if all(states))
        if broad:
            denied = {column for column, states in column_scope.items() if not all(states)}
            exclusions = denied if exclusions is None else exclusions & denied
    if exclusions is None:
        return False, included, set()
    return True, set(), exclusions - included


def _table_permission(evidence: list[dict[str, Any]]) -> dict[str, Any]:
    broad, included, excluded = _select_rights(evidence)
    full = broad and not excluded
    return {
        "permission_class": "full_table" if full else "partial_columns" if broad or included else "revoked",
        "has_access": full,
        "has_column_grants": any(item["grant"]["column"] is not None for item in evidence),
        "granted_columns": sorted(included),
        "excluded_columns": sorted(excluded),
    }


def _active_by_default(evidence: list[dict[str, Any]], subject_type: str) -> bool | None:
    if subject_type == "role":
        return None
    role_evidence = [item for item in evidence if item["role_path"]]
    if not role_evidence:
        return None
    return any(item["active_by_default"] is True for item in role_evidence)


def _resource_classifications(
    metadata_rows: list[dict[str, Any]],
) -> tuple[dict[tuple[str, str], str], set[tuple[str, str]]]:
    distributed: dict[tuple[str, str], tuple[str, str]] = {}
    all_tables: set[tuple[str, str]] = set()
    unresolved: set[tuple[str, str]] = set()
    for row in metadata_rows:
        key = (str(row.get("database") or ""), str(row.get("name") or ""))
        if not all(key):
            continue
        all_tables.add(key)
        if str(row.get("engine") or "").lower() != "distributed":
            continue
        target = _parse_distributed_target(str(row.get("engine_full") or ""))
        if target is None:
            unresolved.add(key)
            continue
        distributed[key] = target
    local_targets = set(distributed.values())
    return (
        {
            key: "base"
            if key in distributed
            else "local"
            if key in local_targets
            else "independent"
            for key in all_tables
        },
        unresolved,
    )


def _distributed_arguments(engine_full: str) -> list[exp.Expression]:
    try:
        expression = parse_one_sql(f"SELECT {engine_full}", "clickhouse").expressions[0]
    except Exception:  # noqa: BLE001 - unsupported macro/expression is intentionally unclassified
        return []
    if not isinstance(expression, exp.Anonymous) or str(expression.this).lower() != "distributed":
        return []
    return expression.expressions


def _parse_distributed_target(engine_full: str) -> tuple[str, str] | None:
    arguments = _distributed_arguments(engine_full)
    if len(arguments) < 3 or not all(isinstance(value, exp.Literal) for value in arguments[1:3]):
        return None
    return (str(arguments[1].this), str(arguments[2].this))


def _quote_literal(value: str) -> str:
    if not _IDENTIFIER.fullmatch(value):
        raise RuntimeError("invalid_metadata_identifier")
    return f"'{value}'"


def _ordered_record_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _canonical_json(value: Any) -> str:
    return json.dumps(
        _canonical_value(value), ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )


def _safe_reason(exc: Exception) -> str:
    text = str(exc).splitlines()[0][:300]
    lowered = text.lower()
    if "unsupported_schema" in lowered:
        return text
    if "unsupported_version" in lowered:
        return text
    if "role_closure_overflow" in lowered:
        return "role_closure_overflow"
    if "distributed_mapping_unresolved" in lowered:
        return "distributed_mapping_unresolved"
    if "invalid_metadata_identifier" in lowered:
        return "invalid_metadata_identifier"
    if text in {"invalid_cluster_config", "cluster_identity_mismatch", "cluster_node_mismatch",
                "cluster_topology_mismatch", "cluster_topology_invalid", "cluster_metadata_response_invalid",
                "cluster_metadata_result_limit_exceeded", "cluster_version_mismatch", "cluster_schema_mismatch",
                "cluster_metadata_changed"}:
        return text
    return exc.__class__.__name__

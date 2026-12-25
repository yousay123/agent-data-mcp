import json
from time import monotonic
from typing import Any
from uuid import uuid4

from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.scope import Scope, traverse_scope

from agent_data_mcp.access_audit_cluster import AuditCluster
from agent_data_mcp.config import Settings
from agent_data_mcp.db.query_executor import (
    ClickHouseJdbcTarget,
    TChouseCQueryExecutor,
    execute_clickhouse_json,
    parse_clickhouse_jdbc_url,
)
from agent_data_mcp.db.sql_parser import parse_one_sql
from agent_data_mcp.models.contracts import ColumnMeta, CredentialRef, QueryResult, ResultClass, Status

NODE_QUERY_NOTICE = "各节点分别应用 SQL 的 LIMIT、排序和聚合，结果按节点拼接。"


def all_node_query_issue(settings: Settings, datasource: str, sql: str) -> tuple[str, str] | None:
    if datasource != "tchouse-c":
        return "all_nodes_unsupported", "该数据源不支持查所有节点"
    if len(sql.encode("utf-8")) > settings.max_sql_bytes:
        return "sql_too_large", "SQL 超过服务容量"
    try:
        expression = parse_one_sql(sql)
        if isinstance(expression, (exp.Select, exp.SetOperation)) and _reads_only_system_tables(expression):
            return None
    except SqlglotError:
        return "parse_error", "无法解析全节点查询 SQL"
    return "all_nodes_system_tables_required", "全节点查询仅支持显式读取 system.* 表的 SELECT"


def _reads_only_system_tables(expression: exp.Expression) -> bool:
    # Scope matters: an unqualified name can be a CTE in one SELECT and a
    # physical table in a sibling SELECT. Check every Table node, even when
    # the optimizer cannot account for it as a source.
    cte_references = {
        id(table)
        for scope in traverse_scope(expression)
        for table, source in scope.selected_sources.values()
        if isinstance(table, exp.Table) and isinstance(source, Scope)
        and source.is_cte and not table.db and not table.catalog
    }
    physical_tables = [
        table for table in expression.find_all(exp.Table)
        if id(table) not in cte_references
    ]
    # IN can name a table without creating a Table node. Dictionary and
    # Join-engine lookups also read a source supplied as a scalar argument.
    indirect_read = any(node.args.get("field") for node in expression.find_all(exp.In))
    indirect_read |= any(
        function.name.lower().startswith(("dict", "joinget"))
        for function in expression.find_all(exp.Anonymous)
    )
    return not indirect_read and bool(physical_tables) and all(
        isinstance(table.this, exp.Identifier)
        and table.db == "system" and not table.catalog
        for table in physical_tables
    )


def execute_all_nodes(
    executor: TChouseCQueryExecutor,
    credential: CredentialRef,
    sql: str,
    timeout_seconds: float,
    max_rows: int | None,
    *,
    service_limit: int | None,
    user_limit: int | None,
) -> QueryResult:
    settings = executor.settings
    started = monotonic()
    deadline = started + timeout_seconds
    row_limit = min(
        limit for limit in (settings.max_rows, max_rows, settings.access_audit_max_rows)
        if limit and limit > 0
    )
    byte_limit = settings.query_max_response_bytes
    query_id = f"q_{uuid4().hex}"
    node_id = "cluster"
    observed_name: str | None = None

    def remaining_time() -> float:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        return remaining

    def topology_query(target: ClickHouseJdbcTarget, topology_sql: str) -> list[dict[str, Any]]:
        nonlocal observed_name
        payload = execute_clickhouse_json(
            target, topology_sql, f"q_{uuid4().hex}", remaining_time(),
            {
                "max_execution_time": str(max(1, int(remaining_time()))),
                "max_result_rows": str(settings.access_audit_max_rows),
                "result_overflow_mode": "throw",
            },
            max_response_bytes=byte_limit,
            direct_target=True,
        )
        observed_name = getattr(payload, "responding_node", None)
        return payload["data"]

    def failure(code: str) -> QueryResult:
        return QueryResult(
            status=Status.ERROR, result_class=ResultClass.INCONCLUSIVE, datasource=credential.datasource,
            query_id=query_id, sql=sql, error_code=code,
            failed_node=node_id if node_id != "cluster" else None,
            execution_ms=int((monotonic() - started) * 1000),
        )

    if not settings.access_audit_cluster_nodes.strip():
        missing = failure("all_nodes_not_configured")
        missing.diagnostic_summary = "数据源未配置查询节点"
        return missing
    display_names: dict[str, str] = {}
    results: list[QueryResult] = []
    row_count = 0
    row_bytes = 0
    try:
        entry = parse_clickhouse_jdbc_url(credential.jdbc_url)
        if entry.user != credential.tchouse_account:
            return failure("all_nodes_account_mismatch")
        cluster = AuditCluster.from_config(
            settings.access_audit_cluster_nodes, entry, settings.access_audit_max_rows,
        )
        topology = cluster.topology(topology_query)
        for node_id, node in cluster.nodes.items():
            cluster.assert_topology(topology_query, topology, node)
            if not observed_name or observed_name in display_names.values():
                return failure("all_nodes_node_identity_unverified")
            display_names[node_id] = observed_name

        for node_id, node in cluster.nodes.items():
            result = executor.run(
                credential, sql, remaining_time(), max_rows=max(1, row_limit - row_count),
                node_target=node.target,
            )
            if result.status != Status.SUCCESS:
                return failure(result.error_code or "all_nodes_query_failed")
            if result.responding_node != display_names[node_id]:
                return failure("all_nodes_node_identity_unverified")
            if results and result.columns != results[0].columns:
                return failure("all_nodes_schema_mismatch")
            if result.row_count != len(result.rows):
                return failure("query_result_incomplete")
            if service_limit is not None and (
                result.row_count >= service_limit
                or (result.rows_before_limit_at_least or 0) > result.row_count
            ):
                return failure("query_result_incomplete")
            row_count += result.row_count
            if row_count > row_limit:
                return failure("query_result_row_limit_exceeded")
            # Bound accumulated rows as nodes complete. The final check also
            # counts the single merged schema, query metadata, and node labels.
            encoded_rows = json.dumps(result.rows, ensure_ascii=False, separators=(",", ":"))
            row_bytes += len(encoded_rows.encode("utf-8")) - 2
            if row_bytes > byte_limit:
                return failure("query_result_byte_limit_exceeded")
            results.append(result)
            cluster.assert_topology(topology_query, topology, node)
            if observed_name != display_names[node_id]:
                return failure("all_nodes_node_identity_unverified")

        node_id = "cluster"
        cluster.assert_topology(topology_query, topology)
        remaining_time()
    except TimeoutError:
        return failure("query_timeout")
    except Exception:  # Transport, topology, and malformed payloads are all fail-closed.
        return failure("all_nodes_topology_or_response_unverified")

    columns = results[0].columns
    names = {column.name.casefold() for column in columns}
    rows = [row for result in results for row in result.rows]
    names.update(key.casefold() for row in rows for key in row)
    label = "_source_node"
    suffix = 1
    while label.casefold() in names:
        suffix += 1
        label = f"_source_node_{suffix}"
    for source, result in zip(cluster.nodes, results, strict=True):
        for row in result.rows:
            row[label] = source
    combined = QueryResult(
        status=Status.SUCCESS, datasource=credential.datasource, query_id=query_id, sql=sql,
        columns=[*columns, ColumnMeta(name=label, type="String")], rows=rows, row_count=row_count,
        source_nodes=list(cluster.nodes), source_node_column=label,
        user_limit_reached=bool(user_limit and any(result.row_count >= user_limit for result in results)),
        user_limit_notice=NODE_QUERY_NOTICE if user_limit else None,
        quality_warnings=[NODE_QUERY_NOTICE],
        execution_ms=int((monotonic() - started) * 1000),
    )
    if len(combined.model_dump_json().encode("utf-8")) > byte_limit:
        return failure("query_result_byte_limit_exceeded")
    if monotonic() > deadline:
        return failure("query_timeout")
    return combined

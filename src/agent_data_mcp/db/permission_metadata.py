"""Recognize the narrow ClickHouse permission metadata query surface."""

import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlglot import exp

from agent_data_mcp.db.sql_guard import SYSTEM_USERS_ALLOWED_COLUMNS
from agent_data_mcp.db.sql_parser import parse_one_sql

TABLE_COLUMNS = {
    "users": SYSTEM_USERS_ALLOWED_COLUMNS,
    "tables": frozenset({"database", "name", "engine"}),
}


def _only_args(node: exp.Expression, *allowed: str) -> bool:
    return all(key in allowed or value is None for key, value in node.args.items())


def _column(node: exp.Expression | None, columns: frozenset[str]) -> bool:
    return (
        isinstance(node, exp.Column)
        and _only_args(node, "this")
        and isinstance(node.this, exp.Identifier)
        and node.name in columns
    )


def _projection(node: exp.Expression, columns: frozenset[str], table: str) -> bool:
    if isinstance(node, exp.Alias):
        if not _only_args(node, "this", "alias") or not isinstance(
            node.args.get("alias"), exp.Identifier
        ):
            return False
        node = node.this
    if _column(node, columns):
        return True
    if table == "tables" and isinstance(node, exp.Literal) and node.is_int and node.this == "1":
        return True
    # The shared ClickHouse parser preserves the native count spelling.
    if (
        node.key not in {"anonymous", "anonymousaggfunc"}
        or node.name.lower() != "count"
        or not _only_args(node, "this", "expressions")
        or len(node.expressions) > 1
    ):
        return False
    if not node.expressions:
        return True
    arg = node.expressions[0]
    return _column(arg, columns) or (isinstance(arg, exp.Star) and _only_args(arg))


def _literal(node: exp.Expression | None) -> bool:
    return isinstance(node, exp.Literal) and (node.is_string or node.is_int)


def _filter(node: exp.Expression, columns: frozenset[str]) -> bool:
    if isinstance(node, exp.Paren) and _only_args(node, "this"):
        return _filter(node.this, columns)
    if isinstance(node, (exp.And, exp.Or)) and _only_args(node, "this", "expression"):
        return _filter(node.this, columns) and _filter(node.expression, columns)
    if not _column(node.this, columns):
        return False
    if isinstance(node, exp.In) and _only_args(node, "this", "expressions"):
        return bool(node.expressions) and all(_literal(item) for item in node.expressions)
    return (
        isinstance(node, (exp.EQ, exp.NEQ, exp.Like))
        and _only_args(node, "this", "expression")
        and _literal(node.expression)
    )


def _named_tables(node: exp.Expression) -> set[str] | None:
    """Require both names under AND; do not treat an OR branch as a bound scope."""
    if isinstance(node, exp.Paren) and _only_args(node, "this"):
        return _named_tables(node.this)
    if isinstance(node, exp.And) and _only_args(node, "this", "expression"):
        left, right = _named_tables(node.this), _named_tables(node.expression)
        return left | right if left is not None and right is not None else None
    if not _column(node.this, TABLE_COLUMNS["tables"]):
        return None
    if isinstance(node, exp.EQ) and _only_args(node, "this", "expression"):
        values = [node.expression]
    elif isinstance(node, exp.In) and _only_args(node, "this", "expressions"):
        values = node.expressions
    else:
        return None
    if not values or not all(
        isinstance(value, exp.Literal) and value.is_string and value.this for value in values
    ):
        return None
    return {node.this.name}


def classify_ck_permission_metadata(sql: str, max_sql_bytes: int) -> tuple[str, str] | None:
    """Return the approved table and normalized single-table SELECT, or fail closed."""
    try:
        if len(sql.encode("utf-8")) > max_sql_bytes:
            return None
        query = parse_one_sql(sql)
        if not isinstance(query, exp.Select) or not _only_args(
            query, "expressions", "from_", "where", "order", "limit", "distinct"
        ):
            return None
        source = query.args.get("from_")
        if not isinstance(source, exp.From) or not _only_args(source, "this"):
            return None
        table = source.this
        if (
            not isinstance(table, exp.Table) or not _only_args(table, "this", "db")
            or not isinstance(table.this, exp.Identifier)
            or not isinstance(table.args.get("db"), exp.Identifier)
            or table.db != "system" or table.name not in TABLE_COLUMNS
        ):
            return None
        columns = TABLE_COLUMNS[table.name]
        if not query.expressions or not all(
            _projection(item, columns, table.name) for item in query.expressions
        ):
            return None
        where = query.args.get("where")
        if where is not None and (
            not isinstance(where, exp.Where) or not _only_args(where, "this")
            or not _filter(where.this, columns)
        ):
            return None
        if table.name == "tables" and (
            where is None or not {"database", "name"} <= (_named_tables(where.this) or set())
        ):
            return None
        order = query.args.get("order")
        if order is not None and (
            not isinstance(order, exp.Order) or not _only_args(order, "expressions")
            or not all(
                isinstance(item, exp.Ordered) and _only_args(item, "this", "desc", "nulls_first")
                and _column(item.this, columns) for item in order.expressions
            )
        ):
            return None
        limit = query.args.get("limit")
        if limit is not None and (
            not isinstance(limit, exp.Limit) or not _only_args(limit, "expression")
            or not isinstance(limit.expression, exp.Literal) or not limit.expression.is_int
            or int(limit.expression.this) <= 0
        ):
            return None
        distinct = query.args.get("distinct")
        if distinct is not None and (not isinstance(distinct, exp.Distinct) or not _only_args(distinct)):
            return None
        return f"system.{table.name}", query.sql(dialect="clickhouse", comments=False)
    except Exception:  # Unsupported or ambiguous syntax is never promoted.
        return None


# The mapping catalogue is deployment-owned. No mapping table or column name
# is built into the service, and invalid configuration never expands egress.
_IDENTIFIER = r"[A-Za-z_][A-Za-z0-9_]{0,127}"
_MAX_MAPPING_KEYS = 200
_MAX_CONFIG_BYTES = 64 * 1024


class PermissionMappingPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    table: str
    key_column: str
    return_columns: list[str] = Field(min_length=1, max_length=32)
    max_keys: int = Field(default=_MAX_MAPPING_KEYS, ge=1, le=_MAX_MAPPING_KEYS)
    latest_partition: bool
    partition_column: str | None = None

    @model_validator(mode="after")
    def validate_mapping(self) -> "PermissionMappingPolicy":
        if not re.fullmatch(rf"{_IDENTIFIER}\.{_IDENTIFIER}", self.table):
            raise ValueError("invalid qualified mapping table")
        if self.table.split(".")[0].lower() in {"system", "information_schema"}:
            raise ValueError("reserved metadata namespace")
        columns = [self.key_column, *self.return_columns]
        if self.partition_column is not None:
            columns.append(self.partition_column)
        if any(not re.fullmatch(_IDENTIFIER, name) for name in columns):
            raise ValueError("invalid mapping column")
        if len(set(self.return_columns)) != len(self.return_columns):
            raise ValueError("duplicate return column")
        if self.latest_partition != (self.partition_column is not None):
            raise ValueError("latest partition requires exactly one partition column")
        return self


class PermissionMappingConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    tables: list[PermissionMappingPolicy] = Field(max_length=64)

    @model_validator(mode="after")
    def unique_tables(self) -> "PermissionMappingConfig":
        if len({policy.table for policy in self.tables}) != len(self.tables):
            raise ValueError("duplicate mapping table")
        return self


class PermissionMappingConfigurationError(ValueError):
    pass


def _unique_json_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for name, value in pairs:
        if name in result:
            raise ValueError("duplicate configuration field")
        result[name] = value
    return result


def load_permission_mapping_policies(path: Path | None) -> dict[str, PermissionMappingPolicy]:
    if path is None:
        return {}
    try:
        if not path.is_absolute():
            raise ValueError("mapping configuration must use an absolute path")
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            before = os.fstat(fd)
            if (
                not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid()
                or stat.S_IMODE(before.st_mode) != 0o600 or before.st_nlink != 1
                or before.st_size > _MAX_CONFIG_BYTES
            ):
                raise ValueError("invalid mapping configuration file")
            with os.fdopen(fd, "rb", closefd=False) as handle:
                raw = handle.read(_MAX_CONFIG_BYTES + 1)
            after = os.fstat(fd)
            if (
                len(raw) > _MAX_CONFIG_BYTES or len(raw) != before.st_size
                or (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_nlink)
                != (after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_nlink)
            ):
                raise ValueError("mapping configuration changed during read")
        finally:
            os.close(fd)
        config = PermissionMappingConfig.model_validate(
            json.loads(raw, object_pairs_hook=_unique_json_object)
        )
        return {policy.table: policy for policy in config.tables}
    except (OSError, ValueError, RecursionError):
        # Never include the private path, field names or parsing input in errors.
        raise PermissionMappingConfigurationError("permission_mapping_config_invalid") from None


@dataclass(frozen=True)
class PermissionMappingQuery:
    table: str
    sql: str
    columns: tuple[str, ...]
    key_count: int
    latest_partition: bool


def classify_configured_permission_mapping(
    sql: str, max_sql_bytes: int, policies: dict[str, PermissionMappingPolicy]
) -> PermissionMappingQuery | None:
    """Admit only a simple keyed lookup and construct the executable SQL."""
    try:
        if not policies or len(sql.encode("utf-8")) > max_sql_bytes:
            return None
        query = parse_one_sql(sql)
        if not isinstance(query, exp.Select) or not _only_args(query, "expressions", "from_", "where"):
            return None
        source = query.args.get("from_")
        if not isinstance(source, exp.From) or not _only_args(source, "this"):
            return None
        table = source.this
        if (
            not isinstance(table, exp.Table) or not _only_args(table, "this", "db")
            or not isinstance(table.this, exp.Identifier)
            or not isinstance(table.args.get("db"), exp.Identifier)
        ):
            return None
        policy = policies.get(f"{table.db}.{table.name}")
        if policy is None:
            return None
        allowed = frozenset(policy.return_columns)
        if not query.expressions or not all(_column(item, allowed) for item in query.expressions):
            return None
        columns = tuple(item.name for item in query.expressions)
        if len(set(columns)) != len(columns):
            return None
        where = query.args.get("where")
        if not isinstance(where, exp.Where) or not _only_args(where, "this"):
            return None
        predicate = where.this
        while isinstance(predicate, exp.Paren) and _only_args(predicate, "this"):
            predicate = predicate.this
        if (
            not isinstance(predicate, exp.In) or not _only_args(predicate, "this", "expressions")
            or not _column(predicate.this, frozenset({policy.key_column}))
            or not 1 <= len(predicate.expressions) <= policy.max_keys
            or not all(_literal(item) for item in predicate.expressions)
        ):
            return None

        # Build entirely from the validated policy, projected columns and
        # parsed literals. The model cannot supply any partition expression.
        database, name = policy.table.split(".")
        qualified_table = exp.Table(
            this=exp.to_identifier(name, quoted=True), db=exp.to_identifier(database, quoted=True)
        )
        key_filter = exp.In(
            this=exp.column(policy.key_column, quoted=True),
            expressions=[item.copy() for item in predicate.expressions],
        )
        condition = key_filter
        if policy.latest_partition:
            partition = exp.column(policy.partition_column, quoted=True)
            latest = exp.select(exp.func("max", partition.copy())).from_(qualified_table.copy())
            condition = exp.and_(
                key_filter, exp.EQ(this=partition, expression=exp.Subquery(this=latest))
            )
        execution = (
            exp.select(*(exp.column(column, quoted=True) for column in columns))
            .from_(qualified_table).where(condition)
        )
        return PermissionMappingQuery(
            table=policy.table, sql=execution.sql(dialect="clickhouse", comments=False),
            columns=columns, key_count=len(predicate.expressions), latest_partition=policy.latest_partition,
        )
    except Exception:  # A parse or generator failure must not authorize a lookup.
        return None


def mapping_response_matches(query: PermissionMappingQuery, response: dict[str, Any]) -> bool:
    """Only the expected explicit columns may cross the direct-return boundary."""
    columns = response.get("columns")
    rows = response.get("rows")
    return (
        response.get("datasource") == "tchouse-c"
        and isinstance(columns, list)
        and [column.get("name") for column in columns if isinstance(column, dict)] == list(query.columns)
        and len(columns) == len(query.columns)
        and isinstance(rows, list)
        and type(response.get("row_count")) is int and response["row_count"] == len(rows)
        and all(isinstance(row, dict) and row.keys() == set(query.columns) for row in rows)
    )

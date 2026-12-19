"""Recognize the narrow ClickHouse permission metadata query surface."""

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

"""Check the table declarations carried by a signed Amber query credential."""
from __future__ import annotations

import re

from sqlglot import exp
from sqlglot.tokens import TokenType

from agent_data_mcp.db.sql_parser import tokenize_sql
from agent_data_mcp.models.contracts import ValidationIssue

# Use a canonical, unambiguous database.table spelling, without SQL quoting.
_NAME = re.compile(r"[\w$]+", re.UNICODE)
_EXEMPT_DATABASES = frozenset({"system", "information_schema", "INFORMATION_SCHEMA"})
NUMERIC_TABLE_FUNCTIONS = frozenset({
    "numbers", "numbers_mt", "zeros", "zeros_mt", "generateseries", "generate_series",
})
_IN_FUNCTIONS = re.compile(r"(?:global)?(?:not|null){0,2}in(?:ignoreset)?", re.IGNORECASE)
_LOOKUP_FUNCTIONS = re.compile(r"(?:dict(?:get|has|isin)|joinget)", re.IGNORECASE)


def _qualified_name(name: str) -> bool:
    parts = name.split(".")
    return len(name) <= 200 and len(parts) == 2 and all(_NAME.fullmatch(p) for p in parts)


def declaration_issue(requires: tuple[str, ...]) -> ValidationIssue | None:
    if any(not _qualified_name(name) for name in requires):
        return ValidationIssue(
            code="invalid_declared_table",
            severity="error",
            message="应用 requires 中的表名格式无效，请使用库名.表名（区分大小写）",
        )
    return None


def _is_visible_cte(node: exp.Expression, name: str) -> bool:
    """A table CTE is visible in its query and later CTEs, not in its own definition."""
    ancestry: set[int] = set()
    ancestor = node.parent
    while ancestor is not None:
        with_clause = ancestor.args.get("with_") or ancestor.args.get("with")
        if isinstance(with_clause, exp.With):
            for cte in with_clause.expressions:
                # Within WITH, only definitions before the containing CTE count.
                if not isinstance(cte, exp.CTE):
                    continue
                if id(cte) in ancestry:
                    if cte.alias == name:
                        return False
                    break
                if cte.alias == name:
                    return not cte.args.get("scalar") and isinstance(cte.this, exp.Query)
        ancestry.add(id(ancestor))
        ancestor = ancestor.parent
    return False


def _numeric_source(node: exp.Expression) -> bool:
    return isinstance(node, exp.Anonymous) and node.name.lower() in NUMERIC_TABLE_FUNCTIONS


def declaration_lookup(
    expression: exp.Expression,
    requires: tuple[str, ...],
    default_database: str | None,
) -> tuple[list[str], ValidationIssue | None]:
    """Return exact SQL references and an error if any cannot be covered by requires.

    Only physical names in SQL are checked. Views/dictionaries retain their logical
    names; their access rules remain the engine's responsibility.
    """
    tables: set[str] = set()
    unresolved = False

    def add(name: str, database: str | None, node: exp.Expression, *, cte: bool = False) -> None:
        nonlocal unresolved
        if cte and not database and _is_visible_cte(node, name):
            return
        if not database:
            database = default_database
        qualified = f"{database}.{name}" if database else ""
        if not _NAME.fullmatch(name) or not _qualified_name(qualified):
            unresolved = True
            return
        tables.add(qualified)

    def add_reference(node: exp.Expression) -> None:
        nonlocal unresolved
        if isinstance(node, exp.Table):
            name, db = node.this, node.args.get("db")
        elif isinstance(node, exp.Column):
            name, db = node.this, node.args.get("table")
        else:
            unresolved = True
            return
        if (
            not isinstance(name, exp.Identifier)
            or (db is not None and not isinstance(db, exp.Identifier))
            or node.args.get("catalog")
            or isinstance(node, exp.Column) and node.args.get("db")
        ):
            unresolved = True
            return
        add(name.name, db.name if db is not None else None, node, cte=True)

    def in_rhs(node: exp.Expression) -> None:
        nonlocal unresolved
        if isinstance(node, (exp.Column, exp.Table)):
            add_reference(node)
        elif isinstance(node, exp.Paren):
            in_rhs(node.this)
        elif isinstance(node, (exp.Query, exp.Tuple, exp.Array, exp.Literal, exp.Boolean, exp.Null)):
            # The main walk checks any nested SELECT or dictionary lookup.
            return
        elif _numeric_source(node):
            return
        elif isinstance(node, exp.Anonymous) and (
            node.name.lower() in {"tuple", "array"} or _LOOKUP_FUNCTIONS.match(node.name)
        ):
            return
        else:
            unresolved = True

    # SHOW is parsed as a raw Command. Only explicitly supported metadata shapes
    # may proceed, so a nested expression cannot hide a lookup in opaque SQL.
    if isinstance(expression, exp.Command):
        suffix = expression.args.get("expression")
        raw = str(suffix.this) if isinstance(suffix, exp.Literal) else ""
        try:
            tokens = tokenize_sql(raw)
        except Exception:
            tokens = []
        words = [token.text.upper() for token in tokens]

        def show_name(index: int) -> tuple[str | None, int]:
            if index >= len(tokens):
                return None, index
            token = tokens[index]
            if token.token_type == TokenType.STRING or not _NAME.fullmatch(token.text):
                return None, index
            return token.text, index + 1

        index = 0
        if str(expression.this).upper() != "SHOW" or not words:
            unresolved = True
        elif words[0] in {"DATABASES", "TABLES", "FUNCTIONS"}:
            index = 1
            if words[0] == "TABLES" and words[index:index + 1] in (["FROM"], ["IN"]):
                database, index = show_name(index + 1)
                unresolved = database is None
        elif words[:2] in (["CREATE", "TABLE"], ["CREATE", "VIEW"], ["COLUMNS", "FROM"]):
            name, index = show_name(2)
            database = None
            if words[index:index + 1] == ["."]:
                database = name
                name, index = show_name(index + 1)
            elif words[0] == "COLUMNS" and words[index:index + 1] in (["FROM"], ["IN"]):
                database, index = show_name(index + 1)
                if database is None:
                    unresolved = True
            if name is None:
                unresolved = True
            else:
                add(name, database, expression)
        else:
            unresolved = True
        if words[index:index + 1] == ["NOT"]:
            index += 1
            if words[index:index + 1] != ["LIKE"]:
                unresolved = True
        if words[index:index + 1] in (["LIKE"], ["ILIKE"]):
            index += 1
            if index < len(tokens) and tokens[index].token_type == TokenType.STRING:
                index += 1
            else:
                unresolved = True
        if words[index:index + 1] == ["LIMIT"]:
            index += 1
            if index < len(tokens) and tokens[index].text.isascii() and tokens[index].text.isdigit():
                index += 1
            else:
                unresolved = True
        if words[index:index + 1] == ["FORMAT"]:
            fmt, index = show_name(index + 1)
            if fmt is None:
                unresolved = True
        if index != len(tokens):
            unresolved = True

    for node in expression.walk():
        if isinstance(node, (exp.From, exp.Join)) and node.args.get("kind") != "ARRAY":
            # A table source represented as another node class must not disappear
            # from the declaration check. FINAL and parenthesized joins are wrappers.
            source = node.this
            while isinstance(source, (exp.Final, exp.Subquery)):
                source = source.this
            if not isinstance(source, (exp.Table, exp.Query)):
                unresolved = True
        if isinstance(node, exp.Table):
            if not (not node.db and not node.catalog and _numeric_source(node.this)):
                add_reference(node)
        elif isinstance(node, exp.In):
            field = node.args.get("field")
            if isinstance(field, exp.Expression):
                in_rhs(field)
            # A single identifier in parentheses can also denote a Set table.
            elif len(node.expressions) == 1:
                rhs = node.expressions[0]
                while isinstance(rhs, exp.Paren):
                    rhs = rhs.this
                # ClickHouse can also resolve a single function on the right as a
                # table function (parentheses alone do not make it a scalar tuple).
                if isinstance(rhs, (exp.Column, exp.Table, exp.Anonymous)):
                    in_rhs(rhs)
        elif isinstance(node, exp.Anonymous):
            if _LOOKUP_FUNCTIONS.match(node.name):
                first = node.expressions[0] if node.expressions else None
                if not isinstance(first, exp.Literal) or not first.is_string:
                    unresolved = True
                    continue
                parts = str(first.this).split(".")
                if len(parts) == 2 and all(_NAME.fullmatch(part) for part in parts):
                    add(parts[1], parts[0], node)
                elif len(parts) == 1 and node.name.lower().startswith("joinget"):
                    add(parts[0], None, node)
                else:
                    # An unqualified dictionary can be a server-configured global dictionary.
                    unresolved = True
            elif _IN_FUNCTIONS.fullmatch(node.name):
                if len(node.expressions) == 2:
                    in_rhs(node.expressions[1])
                else:
                    unresolved = True

    missing = sorted(
        name for name in tables
        if name.split(".", 1)[0] not in _EXEMPT_DATABASES and name not in requires
    )
    if missing or unresolved:
        messages = []
        if missing:
            messages.append("查询用了未声明的表：" + "、".join(missing))
        if unresolved:
            messages.append("SQL 中存在无法确认的表来源，请改用明确的库名.表名")
        messages.append("请在应用的 requires 中补上全部所需表")
        return sorted(tables), ValidationIssue(
            code="undeclared_table",
            severity="error",
            message="；".join(messages),
        )
    return sorted(tables), None

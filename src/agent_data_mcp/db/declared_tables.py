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
# IN can resolve an ordinary function call as a table source. This registry covers
# ClickHouse 23.8 and the upstream table-function registrations, including aliases.
# Update it when the supported engine adds table functions. Unknown FROM/JOIN
# functions are separately refused regardless of this list.
TABLE_FUNCTIONS = NUMERIC_TABLE_FUNCTIONS | frozenset({
    "arrowflight", "azureblobstorage", "azureblobstoragecluster", "bigquery",
    "cluster", "clusterallreplicas", "cosn", "dictionary",
    "deltalake", "deltalakes3", "deltalakeazure", "deltalakelocal",
    "deltalakecluster", "deltalakes3cluster", "deltalakeazurecluster",
    "elasticsearch", "eval", "executable", "file", "filecluster",
    "filesystem", "format", "fuzzjson", "fuzzquery", "gcs",
    "generaterandom", "hdfs", "hdfscluster", "hive", "hudi", "hudicluster",
    "iceberg", "icebergs3", "icebergazure", "iceberghdfs", "iceberglocal",
    "icebergcluster", "icebergs3cluster", "icebergazurecluster", "iceberghdfscluster", "iceberglocalcluster",
    "input", "jdbc", "loop",
    "meilisearch", "merge", "mergetreeanalyzeindexes", "mergetreecodecblockcounts",
    "mergetreeindex", "mergetreeprojection", "mergetreetextindex", "mongodb",
    "mssql", "mysql", "null", "obfuscate", "odbc", "oracle", "oss",
    "paimon", "paimons3", "paimonazure", "paimonhdfs", "paimonlocal",
    "paimoncluster", "paimons3cluster", "paimonazurecluster", "paimonhdfscluster",
    "postgresql", "primes", "prometheusquery", "prometheusqueryrange", "redis",
    "remote", "remotesecure", "s3", "s3cluster", "sftp", "sftpcluster", "sqlite",
    "timeseriesdata", "timeseriesmetricfamilies", "timeseriesmetrics", "timeseriessamples",
    "timeseriesselector", "timeseriestags", "timeseriestimeranges", "traceview",
    "url", "urlcluster", "values", "view", "viewexplain", "viewifpermitted", "ytsaurus",
})
_IN_FUNCTIONS = re.compile(r"(?:global)?(?:not|null){0,2}in(?:ignoreset)?", re.IGNORECASE)
_LOOKUP_FUNCTIONS = re.compile(r"(?:dict(?:get|has|isin)|joinget)", re.IGNORECASE)


def is_qualified_table_name(name: str) -> bool:
    parts = name.split(".")
    return len(name) <= 200 and len(parts) == 2 and all(_NAME.fullmatch(p) for p in parts)


def declaration_issue(requires: tuple[str, ...]) -> ValidationIssue | None:
    if any(not is_qualified_table_name(name) for name in requires):
        return ValidationIssue(
            code="invalid_declared_table",
            severity="error",
            message="应用 requires 中的表名格式无效，请使用库名.表名（区分大小写）",
        )
    return None


def _visible_cte(node: exp.Expression, name: str) -> exp.CTE | None:
    """A WITH binding is visible in its query and later CTEs, not in its own definition."""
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
                        return None
                    break
                if cte.alias == name:
                    return cte
        ancestry.add(id(ancestor))
        ancestor = ancestor.parent
    return None


def _numeric_source(node: exp.Expression) -> bool:
    return isinstance(node, exp.Anonymous) and node.name.lower() in NUMERIC_TABLE_FUNCTIONS


def _source_label(node: exp.Expression | None) -> str:
    """Describe a source without serializing function arguments or SQL literals."""
    if isinstance(node, exp.Anonymous):
        return (node.name if _NAME.fullmatch(node.name) and len(node.name) <= 200 else "函数") + "()"
    if isinstance(node, exp.Identifier):
        return node.name if _NAME.fullmatch(node.name) and len(node.name) <= 200 else "标识符"
    if isinstance(node, exp.Dot):
        return f"{_source_label(node.this)}.{_source_label(node.expression)}"
    if isinstance(node, (exp.Table, exp.Column)):
        parts = [node.args.get(key) for key in ("catalog", "db", "table", "this")]
        return ".".join(_source_label(part) for part in parts if part is not None)
    return node.key if node is not None else "未知来源"


def _looks_like_parameterized_view(node: exp.Anonymous) -> bool:
    # ClickHouse parameterized views take named arguments. Unqualified calls of
    # this shape are ambiguous with scalar functions; require explicit SQL.
    return bool(node.expressions) and all(
        isinstance(arg, exp.EQ)
        and isinstance(arg.this, exp.Column)
        and not arg.this.table
        for arg in node.expressions
    )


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
    unresolved: set[str] = set()

    def add(name: str, database: str | None, node: exp.Expression, *, cte: bool = False) -> None:
        if cte and not database:
            binding = _visible_cte(node, name)
            if binding is not None and not binding.args.get("scalar") and isinstance(binding.this, exp.Query):
                return
        if not database:
            database = default_database
        qualified = f"{database}.{name}" if database else ""
        if not _NAME.fullmatch(name) or not is_qualified_table_name(qualified):
            unresolved.add(_source_label(node))
            return
        tables.add(qualified)

    def add_reference(node: exp.Expression) -> None:
        if isinstance(node, exp.Table):
            name, db = node.this, node.args.get("db")
        elif isinstance(node, exp.Column):
            name, db = node.this, node.args.get("table")
        else:
            unresolved.add(_source_label(node))
            return
        if (
            not isinstance(name, exp.Identifier)
            or (db is not None and not isinstance(db, exp.Identifier))
            or node.args.get("catalog")
            or isinstance(node, exp.Column) and node.args.get("db")
        ):
            unresolved.add(_source_label(node))
            return
        # SQLGlot may parse dictionary('db.name') as the table name "dictionary"
        # with an anonymous list of column aliases. Do not authorize the fake name.
        alias = node.args.get("alias")
        if (
            isinstance(node, exp.Table)
            and name.name.lower() in TABLE_FUNCTIONS
            and isinstance(alias, exp.TableAlias)
            and alias.this is None
            and alias.columns
        ):
            unresolved.add(f"{_source_label(name)}()")
            return
        add(name.name, db.name if db is not None else None, node, cte=True)

    def in_rhs(node: exp.Expression, bindings: set[int] | None = None) -> None:
        if isinstance(node, exp.Paren):
            in_rhs(node.this, bindings)
        elif isinstance(node, exp.Column):
            # Only IN may substitute a scalar WITH binding. FROM must continue
            # to treat the same name as a physical table. Follow aliases rather
            # than blindly trusting them: an alias can itself name a table.
            binding = _visible_cte(node, node.name) if not node.table else None
            if binding is not None and binding.args.get("scalar"):
                seen = bindings if bindings is not None else set()
                if id(binding) in seen:
                    unresolved.add(_source_label(node))
                    return
                in_rhs(binding.this, seen | {id(binding)})
            else:
                add_reference(node)
        elif isinstance(node, exp.Table):
            add_reference(node)
        elif isinstance(node, exp.Dot) and isinstance(node.expression, exp.Func):
            unresolved.add(_source_label(node))
        elif isinstance(node, exp.Anonymous):
            # Parentheses around one function do not prove a scalar set. Reject
            # table functions and ambiguous named-argument view invocations;
            # ordinary expressions (e.g. toDate, lower) remain valid.
            name = node.name.lower()
            if name not in NUMERIC_TABLE_FUNCTIONS and not _LOOKUP_FUNCTIONS.match(name) and (
                name in TABLE_FUNCTIONS or _looks_like_parameterized_view(node)
            ):
                unresolved.add(_source_label(node))
        # Other ordinary RHS values are not table expressions. The main AST
        # walk still checks nested queries and dictionary/join lookups.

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
            unresolved.add("SHOW")
        elif words[0] in {"DATABASES", "TABLES", "FUNCTIONS"}:
            index = 1
            if words[0] == "TABLES" and words[index:index + 1] in (["FROM"], ["IN"]):
                database, index = show_name(index + 1)
                if database is None:
                    unresolved.add("SHOW")
        elif words[:2] in (["CREATE", "TABLE"], ["CREATE", "VIEW"], ["COLUMNS", "FROM"]):
            name, index = show_name(2)
            database = None
            if words[index:index + 1] == ["."]:
                database = name
                name, index = show_name(index + 1)
            elif words[0] == "COLUMNS" and words[index:index + 1] in (["FROM"], ["IN"]):
                database, index = show_name(index + 1)
                if database is None:
                    unresolved.add("SHOW")
            if name is None:
                unresolved.add("SHOW")
            else:
                add(name, database, expression)
        else:
            unresolved.add("SHOW")
        if words[index:index + 1] == ["NOT"]:
            index += 1
            if words[index:index + 1] != ["LIKE"]:
                unresolved.add("SHOW")
        if words[index:index + 1] in (["LIKE"], ["ILIKE"]):
            index += 1
            if index < len(tokens) and tokens[index].token_type == TokenType.STRING:
                index += 1
            else:
                unresolved.add("SHOW")
        if words[index:index + 1] == ["LIMIT"]:
            index += 1
            if index < len(tokens) and tokens[index].text.isascii() and tokens[index].text.isdigit():
                index += 1
            else:
                unresolved.add("SHOW")
        if words[index:index + 1] == ["FORMAT"]:
            fmt, index = show_name(index + 1)
            if fmt is None:
                unresolved.add("SHOW")
        if index != len(tokens):
            unresolved.add("SHOW")

    for node in expression.walk():
        if isinstance(node, (exp.From, exp.Join)) and node.args.get("kind") != "ARRAY":
            # A table source represented as another node class must not disappear
            # from the declaration check. FINAL and parenthesized joins are wrappers.
            source = node.this
            while isinstance(source, (exp.Final, exp.Subquery)):
                source = source.this
            if not isinstance(source, (exp.Table, exp.Query)):
                unresolved.add(_source_label(source))
        if isinstance(node, exp.Table):
            if not (not node.db and not node.catalog and _numeric_source(node.this)):
                add_reference(node)
        elif isinstance(node, exp.In):
            field = node.args.get("field")
            if isinstance(field, exp.Expression):
                in_rhs(field)
            # A single identifier in parentheses can also denote a Set table.
            elif len(node.expressions) == 1:
                # Parentheses around one expression do not make it a value tuple.
                in_rhs(node.expressions[0])
        elif isinstance(node, exp.Anonymous):
            if _LOOKUP_FUNCTIONS.match(node.name):
                first = node.expressions[0] if node.expressions else None
                if not isinstance(first, exp.Literal) or not first.is_string:
                    unresolved.add(_source_label(node))
                    continue
                parts = str(first.this).split(".")
                if len(parts) == 2 and all(_NAME.fullmatch(part) for part in parts):
                    add(parts[1], parts[0], node)
                elif len(parts) == 1 and node.name.lower().startswith("joinget"):
                    add(parts[0], None, node)
                else:
                    # An unqualified dictionary can be a server-configured global dictionary.
                    unresolved.add(_source_label(node))
            elif _IN_FUNCTIONS.fullmatch(node.name):
                if len(node.expressions) == 2:
                    in_rhs(node.expressions[1])
                else:
                    unresolved.add(_source_label(node))

    missing = sorted(
        name for name in tables
        if name.split(".", 1)[0] not in _EXEMPT_DATABASES and name not in requires
    )
    if missing or unresolved:
        messages = []
        if missing:
            messages.append("查询用了未声明的表：" + "、".join(missing))
            messages.append("请在应用的 requires 中补上上述表")
        if unresolved:
            messages.append("SQL 中存在无法确认的表来源：" + "、".join(sorted(unresolved)))
            messages.append("请改用明确的库名.表名或普通值表达式")
        return sorted(tables), ValidationIssue(
            code="undeclared_table",
            severity="error",
            message="；".join(messages),
        )
    return sorted(tables), None

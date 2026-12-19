"""Shared structural SQL parsing without translating native function calls."""

from sqlglot import Dialect, exp
from sqlglot.errors import ParseError
from sqlglot.tokens import Token

# These are SQL grammar forms, not a function permission list. Ordinary calls
# use their native spelling, including dialect parser shortcuts such as median.
SQL_SYNTAX_FUNCTIONS = frozenset({
    "CAST", "TRY_CAST", "SAFE_CAST", "EXTRACT", "TRIM", "SUBSTRING",
    "POSITION", "OVERLAY", "COLUMNS",
})


def parse_sql(sql: str, dialect: str = "clickhouse") -> list[exp.Expression | None]:
    source = Dialect.get_or_raise(dialect)
    parser = source.parser()
    # Instance-local: retain native names/arguments while preserving the
    # dialect's structural parsers (CAST, windows, subqueries, etc.).
    if source == Dialect.get_or_raise("clickhouse"):
        parser.FUNCTIONS = {}
        parser.FUNCTION_PARSERS = {name: parse for name, parse in parser.FUNCTION_PARSERS.items()
                                   if name in SQL_SYNTAX_FUNCTIONS}
    return parser.parse(source.tokenize(sql), sql)


def parse_one_sql(sql: str, dialect: str = "clickhouse") -> exp.Expression:
    expressions = parse_sql(sql, dialect)
    if len(expressions) != 1 or expressions[0] is None:
        raise ParseError("Expected one SQL expression")
    return expressions[0]


def tokenize_sql(sql: str, dialect: str = "clickhouse") -> list[Token]:
    return Dialect.get_or_raise(dialect).tokenize(sql)

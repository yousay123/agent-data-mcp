import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from urllib.parse import parse_qsl, quote_plus, urlencode, urlparse

from sqlglot.errors import SqlglotError
from sqlglot.tokens import TokenType

from agent_data_mcp.config import Settings
from agent_data_mcp.credentials.base import (
    CredentialBackendUnavailable,
    CredentialConfigurationMissing,
    CredentialMappingAmbiguous,
    CredentialMappingUnavailable,
    CredentialResolver,
    UnsupportedCredentialDatasource,
)
from agent_data_mcp.db.sql_parser import tokenize_sql
from agent_data_mcp.models.contracts import CredentialRef, UserContext


# MySQL client error codes that mean the connection itself failed (server
# gone, handshake dropped, network unreachable). The credential lookup is a
# read-only SELECT, so retrying it on a fresh connection is safe.
TRANSIENT_MYSQL_ERROR_CODES = frozenset({2003, 2006, 2013, 2055})
MAPPING_FALLBACK_MAX_ENTRIES = 1024

MappingRow = tuple[str, str, str | None]


@dataclass(frozen=True)
class JdbcMysqlTarget:
    host: str
    port: int
    database: str


class TChouseDCredentialResolver(CredentialResolver):
    """Resolve user-scoped TChouse-C credentials from TChouse-D by Feishu union_id."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        # Last successful lookups, kept only in process memory. They are used
        # only when TChouse-D cannot be reached, never instead of a live lookup,
        # so a removed mapping takes effect on the next successful query.
        # Entries are (lookup_seq, looked_up_at, mapping); mapping None marks a
        # lookup that found no mapping, so an older in-flight lookup finishing
        # later cannot write the revoked mapping back.
        self._fallback: OrderedDict[str, tuple[int, float, MappingRow | None]] = OrderedDict()
        self._fallback_lock = threading.Lock()
        self._lookup_seq = 0
        # Lookups started at or before this sequence may no longer be compared
        # against an evicted entry, so they are not allowed to write.
        self._evicted_seq_floor = 0

    def resolve(self, user: UserContext, datasource: str = "tchouse-c") -> CredentialRef | None:
        datasource = datasource.lower()
        if datasource == "tchouse-d":
            return self._configured_tchouse_d_credential(user)
        if datasource != "tchouse-c":
            raise UnsupportedCredentialDatasource(datasource)

        return self._resolve_tchouse_c(user)

    def resolve_unique(self, user: UserContext) -> CredentialRef:
        """Audit must detect ambiguity and cannot rely on a cached mapping."""
        return self._resolve_tchouse_c(user, unique=True)

    def resolve_unique_account(self, user: UserContext) -> str:
        """Return the target account name without constructing a connection credential."""
        account, _, _ = self._mapping_for_user(user, unique=True)
        return account

    def _mapping_for_user(self, user: UserContext, *, unique: bool) -> MappingRow:
        try:
            return self._query_tchouse_c_account(user.union_id, unique=unique)
        except LookupError as exc:
            raise CredentialMappingUnavailable("tchouse-c") from exc

    def _resolve_tchouse_c(self, user: UserContext, *, unique: bool = False) -> CredentialRef:
        tchouse_c_jdbc_base_url = self.settings.tchouse_c_jdbc_base_url
        if not tchouse_c_jdbc_base_url:
            raise ValueError("TCHOUSE_C_JDBC_BASE_URL is required")
        account, password, email = self._mapping_for_user(user, unique=unique)
        jdbc_url = build_tchouse_c_jdbc_url(
            tchouse_c_jdbc_base_url,
            account,
            password,
        )
        return CredentialRef(
            user_union_id=user.union_id,
            user_email=email,
            tchouse_account=account,
            jdbc_url=jdbc_url,
            password_secret_ref=f"tchouse-d://union_id/{user.union_id}",
            datasource="tchouse-c",
            engine="tchouse-c",
        )

    def _configured_tchouse_d_credential(self, user: UserContext) -> CredentialRef | None:
        username = self.settings.tchouse_d_username
        password = (
            self.settings.tchouse_d_password.get_secret_value()
            if self.settings.tchouse_d_password
            else None
        )
        if not username or not password:
            raise CredentialConfigurationMissing("TCHOUSE_D_USERNAME/TCHOUSE_D_PASSWORD")
        tchouse_d_jdbc_url = self.settings.tchouse_d_jdbc_url
        if not tchouse_d_jdbc_url:
            raise ValueError("TCHOUSE_D_JDBC_URL is required")
        return CredentialRef(
            user_union_id=user.union_id,
            user_email=user.email,
            tchouse_account=username,
            jdbc_url=build_mysql_jdbc_url(tchouse_d_jdbc_url, username, password),
            password_secret_ref="settings://TCHOUSE_D_PASSWORD",
            datasource="tchouse-d",
            engine="mysql",
        )

    def _query_tchouse_c_account(self, union_id: str, *, unique: bool = False) -> MappingRow:
        tchouse_d_jdbc_url = self.settings.tchouse_d_jdbc_url
        if not tchouse_d_jdbc_url:
            raise ValueError("TCHOUSE_D_JDBC_URL is required")
        target = parse_jdbc_mysql_url(tchouse_d_jdbc_url)
        username = self.settings.tchouse_d_username
        password = (
            self.settings.tchouse_d_password.get_secret_value()
            if self.settings.tchouse_d_password
            else None
        )
        if not username or not password:
            raise ValueError("TCHOUSE_D_USERNAME and TCHOUSE_D_PASSWORD are required")
        credential_sql = self.settings.tchouse_d_credential_sql
        if not credential_sql or not credential_sql.strip():
            raise CredentialConfigurationMissing("TCHOUSE_D_CREDENTIAL_SQL")
        if unique:
            try:
                tokens = tokenize_sql(credential_sql, "mysql")
            except SqlglotError:
                raise CredentialConfigurationMissing("ambiguous_mapping_cannot_be_checked") from None
            if any(
                token.token_type in {TokenType.LIMIT, TokenType.OFFSET, TokenType.FETCH, TokenType.TOP}
                for token in tokens
            ):
                raise CredentialConfigurationMissing("ambiguous_mapping_cannot_be_checked")

        try:
            import pymysql
        except ImportError as exc:
            raise RuntimeError("pymysql is required: install with `pip install -e '.[mysql]'`") from exc

        connect_options: dict[str, object] = {}
        if self.settings.tchouse_d_connect_timeout_seconds is not None:
            connect_options["connect_timeout"] = self.settings.tchouse_d_connect_timeout_seconds
        if self.settings.tchouse_d_read_timeout_seconds is not None:
            connect_options["read_timeout"] = self.settings.tchouse_d_read_timeout_seconds

        if unique:
            # Audit is a live point-in-time check. Bound the read even when normal
            # credential resolution has no explicit TChouse-D read timeout.
            connect_options.setdefault("read_timeout", self.settings.query_timeout_seconds)
        attempts = self.settings.tchouse_d_connect_retries + 1
        started = time.monotonic()
        lookup_seq = self._next_lookup_seq() if not unique else 0
        for attempt in range(attempts):
            try:
                row = self._fetch_mapping_row(
                    pymysql, target, username, password, credential_sql, union_id,
                    connect_options, unique=unique,
                )
                break
            except (pymysql.err.MySQLError, OSError) as exc:
                transient = _is_transient_connection_error(exc)
                if transient and attempt + 1 < attempts:
                    time.sleep(self.settings.tchouse_d_retry_backoff_seconds * (attempt + 1))
                    continue
                if transient and not unique:
                    cached = self._fallback_get(union_id)
                    if cached is not None:
                        return cached
                raise CredentialBackendUnavailable(
                    "tchouse_d_connection_failed" if transient else "tchouse_d_query_failed",
                    operation="credential_mapping_lookup",
                    retryable=transient,
                    elapsed_ms=round((time.monotonic() - started) * 1000),
                ) from exc

        if not row:
            if not unique:
                self._fallback_record(union_id, lookup_seq, started, None)
            raise LookupError(f"No TChouse-C credential mapping found for union_id={union_id}")

        try:
            mapping = _mapping_from_row(row)
        except ValueError:
            # The live answer is unusable: forget any earlier mapping too.
            if not unique:
                self._fallback_record(union_id, lookup_seq, started, None)
            raise
        if not unique:
            self._fallback_record(union_id, lookup_seq, started, mapping)
        return mapping

    @staticmethod
    def _fetch_mapping_row(
        pymysql,
        target: "JdbcMysqlTarget",
        username: str,
        password: str,
        credential_sql: str,
        union_id: str,
        connect_options: dict[str, object],
        *,
        unique: bool = False,
    ):
        connection = pymysql.connect(
            host=target.host,
            port=target.port,
            user=username,
            password=password,
            database=target.database,
            cursorclass=pymysql.cursors.DictCursor,
            **connect_options,
        )
        try:
            with connection.cursor() as cursor:
                cursor.execute(credential_sql, (union_id,))
                row = cursor.fetchone()
                if unique and row is not None and cursor.fetchone() is not None:
                    raise CredentialMappingAmbiguous("ambiguous_account")
                return row
        finally:
            connection.close()

    def _next_lookup_seq(self) -> int:
        with self._fallback_lock:
            self._lookup_seq += 1
            return self._lookup_seq

    def _fallback_get(self, union_id: str) -> MappingRow | None:
        ttl = self.settings.tchouse_d_mapping_fallback_ttl_seconds
        if ttl <= 0:
            return None
        with self._fallback_lock:
            entry = self._fallback.get(union_id)
            if entry is None:
                return None
            _, looked_up_at, mapping = entry
            if time.monotonic() - looked_up_at > ttl:
                return None
            return mapping

    def _fallback_record(
        self,
        union_id: str,
        lookup_seq: int,
        looked_up_at: float,
        mapping: MappingRow | None,
    ) -> None:
        if self.settings.tchouse_d_mapping_fallback_ttl_seconds <= 0:
            return
        with self._fallback_lock:
            if lookup_seq <= self._evicted_seq_floor:
                return
            current = self._fallback.get(union_id)
            if current is not None and current[0] > lookup_seq:
                # A newer lookup already decided; never overwrite it with an
                # older result (in particular never undo a removed mapping).
                return
            self._fallback[union_id] = (lookup_seq, looked_up_at, mapping)
            self._fallback.move_to_end(union_id)
            while len(self._fallback) > MAPPING_FALLBACK_MAX_ENTRIES:
                _, (evicted_seq, _, _) = self._fallback.popitem(last=False)
                self._evicted_seq_floor = max(self._evicted_seq_floor, evicted_seq)


def _is_transient_connection_error(exc: BaseException) -> bool:
    if isinstance(exc, OSError):
        return True
    # pymysql raises InterfaceError(0, "") when the connection is already closed.
    if exc.__class__.__name__ == "InterfaceError":
        return True
    code = exc.args[0] if exc.args else None
    return isinstance(code, int) and code in TRANSIENT_MYSQL_ERROR_CODES


def _mapping_from_row(row) -> MappingRow:
    account = (
        row.get("tchouse_account")
        or row.get("account")
        or row.get("username")
    )
    credential_password = (
        row.get("tchouse_password")
        or row.get("password")
        or row.get("pwd")
    )
    if not account or not credential_password:
        raise ValueError(
            "TChouse-D credential SQL must return tchouse_account and tchouse_password"
        )
    email = row.get("user_email") or row.get("email") or row.get("enterprise_email")
    return (
        str(account).strip(),
        str(credential_password).strip(),
        str(email).strip() if email else None,
    )


def build_tchouse_c_jdbc_url(base_url: str, account: str, password: str) -> str:
    separator = ";" if ";" not in base_url else ";"
    return f"{base_url}{separator}user={account};password={password}"


def build_mysql_jdbc_url(base_url: str, username: str, password: str) -> str:
    if "?" in base_url:
        prefix, query = base_url.split("?", maxsplit=1)
        params = dict(parse_qsl(query, keep_blank_values=True))
    else:
        prefix, params = base_url, {}
    params["user"] = username
    params["password"] = password
    return f"{prefix}?{urlencode(params, quote_via=quote_plus)}"


def parse_jdbc_mysql_url(jdbc_url: str) -> JdbcMysqlTarget:
    raw_url = jdbc_url.removeprefix("jdbc:")
    parsed = urlparse(raw_url)
    if parsed.scheme != "mysql" or not parsed.hostname:
        raise ValueError(f"Invalid JDBC MySQL URL: {jdbc_url}")
    database = parsed.path.lstrip("/")
    if not database:
        raise ValueError(f"JDBC MySQL URL must include database: {jdbc_url}")
    return JdbcMysqlTarget(
        host=parsed.hostname,
        port=parsed.port or 3306,
        database=database,
    )

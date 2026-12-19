import json
import threading
import time
from abc import ABC, abstractmethod
from collections import OrderedDict
from pathlib import Path
from urllib.error import HTTPError, URLError
from uuid import uuid4

from agent_data_mcp.config import Settings
from agent_data_mcp.db.query_executor import (
    execute_clickhouse_json,
    is_transient_clickhouse_http_error,
    read_http_error_body,
    parse_clickhouse_jdbc_url,
)

METADATA_CACHE_MAX_ENTRIES = 4096
from agent_data_mcp.models.contracts import CredentialRef, ResolvedPrincipal, TableMeta


class MetadataAccessDenied(Exception):
    """The current database account cannot access a table."""


class MetadataLookupError(Exception):
    """The catalog could not complete a metadata lookup."""


class MetadataCatalog(ABC):
    @abstractmethod
    def describe_table(
        self, full_name: str, credential: ResolvedPrincipal | None = None
    ) -> TableMeta | None:
        """Return allowed TChouse-C table metadata."""

    @abstractmethod
    def suggest_tables(
        self, full_name: str, limit: int = 5, credential: ResolvedPrincipal | None = None
    ) -> list[TableMeta]:
        """Return nearby allowed tables for user-facing clarification."""


class MemoryMetadataCatalog(MetadataCatalog):
    def __init__(self, tables: list[TableMeta] | None = None) -> None:
        self._tables = {
            _table_key(table.full_name): table
            for table in (tables if tables is not None else _example_tables())
        }

    @classmethod
    def from_file(cls, path: Path) -> "MemoryMetadataCatalog":
        return cls(_read_tables(path))

    def describe_table(
        self, full_name: str, credential: CredentialRef | None = None
    ) -> TableMeta | None:
        return self._tables.get(_table_key(full_name))

    def suggest_tables(
        self, full_name: str, limit: int = 5, credential: CredentialRef | None = None
    ) -> list[TableMeta]:
        tokens = _table_tokens(full_name)
        if not tokens:
            return list(self._tables.values())[:limit]

        scored: list[tuple[int, TableMeta]] = []
        for table in self._tables.values():
            haystack = f"{table.full_name} {table.description or ''}".lower()
            score = sum(1 for token in tokens if token in haystack)
            if score:
                scored.append((score, table))

        return [table for _, table in sorted(scored, key=lambda row: row[0], reverse=True)[:limit]]


class TChouseCMetadataCatalog(MetadataCatalog):
    """Probe table access from TChouse-C with the current user's credential."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        # Successful probes only, so a revoked grant is noticed within the TTL.
        # The query itself still runs as the user, so ClickHouse re-checks access.
        self._cache: OrderedDict[tuple[str, str, str], tuple[float, TableMeta]] = OrderedDict()
        self._cache_lock = threading.Lock()

    def describe_table(
        self, full_name: str, credential: CredentialRef | None = None
    ) -> TableMeta | None:
        if credential is None or credential.datasource != "tchouse-c":
            raise MetadataAccessDenied("missing TChouse-C credential")

        database, table = _split_table_name(full_name, credential)
        cache_key = (credential.tchouse_account, database, table)
        cached = self._cache_get(cache_key)
        if cached is not None:
            return cached

        target = parse_clickhouse_jdbc_url(credential.jdbc_url)
        sql = f"SELECT 1 FROM {_identifier(database)}.{_identifier(table)} LIMIT 0"
        attempts = self.settings.ck_transient_max_attempts
        for attempt in range(attempts):
            last = attempt + 1 >= attempts
            try:
                execute_clickhouse_json(
                    target=target,
                    sql=sql,
                    query_id=f"metadata_probe_table_{uuid4().hex}",
                    timeout_seconds=min(self.settings.query_timeout_seconds, 15),
                )
                break
            except HTTPError as exc:
                message = _read_http_error(exc)
                if message is None:
                    # Connection dropped while reading the error body.
                    if exc.code in (401, 403):
                        raise MetadataAccessDenied(f"HTTP {exc.code}") from exc
                    if last:
                        raise MetadataLookupError(f"HTTP {exc.code}") from exc
                elif not is_transient_clickhouse_http_error(exc.code, message):
                    # 401/403 and ClickHouse verdicts on the table or account.
                    raise MetadataAccessDenied(message) from exc
                if last:
                    raise MetadataLookupError(f"HTTP {exc.code}") from exc
            except (URLError, OSError) as exc:
                # Connection failures and timeouts: the probe is a cheap
                # LIMIT 0 read, so retrying it is safe.
                if last:
                    raise MetadataLookupError(exc.__class__.__name__) from exc
            except Exception as exc:
                raise MetadataLookupError(str(exc)) from exc
            time.sleep(self.settings.ck_retry_backoff_seconds * (attempt + 1))

        meta = TableMeta(database=database, table=table)
        self._cache_put(cache_key, meta)
        return meta

    def _cache_get(self, key: tuple[str, str, str]) -> TableMeta | None:
        ttl = self.settings.ck_metadata_cache_ttl_seconds
        with self._cache_lock:
            entry = self._cache.get(key)
            if entry is None:
                return None
            stored_at, meta = entry
            if time.monotonic() - stored_at > ttl:
                del self._cache[key]
                return None
            return meta

    def _cache_put(self, key: tuple[str, str, str], meta: TableMeta) -> None:
        if self.settings.ck_metadata_cache_ttl_seconds <= 0:
            return
        with self._cache_lock:
            self._cache[key] = (time.monotonic(), meta)
            self._cache.move_to_end(key)
            while len(self._cache) > METADATA_CACHE_MAX_ENTRIES:
                self._cache.popitem(last=False)

    def suggest_tables(
        self, full_name: str, limit: int = 5, credential: CredentialRef | None = None
    ) -> list[TableMeta]:
        if credential is None or credential.datasource != "tchouse-c":
            return []

        target = parse_clickhouse_jdbc_url(credential.jdbc_url)
        tokens = _table_tokens(full_name)
        if not tokens:
            return []

        predicates = [
            f"(database ILIKE {_quote(f'%{token}%')} OR name ILIKE {_quote(f'%{token}%')})"
            for token in tokens[:4]
        ]
        sql = (
            "SELECT database, name AS table "
            "FROM system.tables "
            f"WHERE {' OR '.join(predicates)} "
            f"ORDER BY database, name LIMIT {limit}"
        )
        try:
            payload = execute_clickhouse_json(
                target=target,
                sql=sql,
                query_id=f"metadata_suggest_tables_{uuid4().hex}",
                timeout_seconds=min(self.settings.query_timeout_seconds, 15),
            )
        except Exception:
            return []

        return [
            TableMeta(database=str(row.get("database")), table=str(row.get("table")))
            for row in payload.get("data", [])
            if row.get("database") and row.get("table")
        ]


def _read_tables(path: Path) -> list[TableMeta]:
    entries = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(entries, list):
        raise ValueError("Memory metadata must be a list of table definitions")
    return [TableMeta.model_validate(entry) for entry in entries]


def _example_tables() -> list[TableMeta]:
    return _read_tables(Path(__file__).with_name("example_metadata.json"))


def _table_key(full_name: str) -> str:
    return full_name.lower()


def _table_tokens(full_name: str) -> list[str]:
    return [token for token in full_name.lower().replace(".", "_").split("_") if token]


def _split_table_name(full_name: str, credential: CredentialRef) -> tuple[str, str]:
    parts = [part.strip("` ").lower() for part in full_name.split(".") if part.strip("` ")]
    if len(parts) >= 2:
        return parts[-2], parts[-1]
    target = parse_clickhouse_jdbc_url(credential.jdbc_url)
    return target.database.lower(), parts[0]


def _quote(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"


def _identifier(value: str) -> str:
    return "`" + value.replace("`", "``") + "`"


def _read_http_error(exc: HTTPError) -> str | None:
    body = read_http_error_body(exc, 16 * 1024)
    if body is None:
        return None
    first_line = body.strip().splitlines()[0] if body.strip() else str(exc.reason)
    return first_line

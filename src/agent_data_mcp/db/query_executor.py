import http.client
import json
import re
import socket
import threading
import time
import uuid
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

from agent_data_mcp.config import Settings
from agent_data_mcp.models.contracts import (
    ColumnMeta,
    CredentialRef,
    QueryResult,
    ResolvedPrincipal,
    ResultClass,
    Status,
)

_CK_CODE = re.compile(r"Code:\s*(\d+)")
_CK_NAME = re.compile(r"\(([A-Z][A-Z0-9_]+)\)(?=\s*(?:\(version\b|$))")
_POLICY_ERROR_NAMES = {
    "ACCESS_DENIED",
    "AUTHENTICATION_FAILED",
    "IP_ADDRESS_NOT_ALLOWED",
    "UNKNOWN_USER",
}
_RESOURCE_LIMIT_ERROR_NAMES = {
    "MEMORY_LIMIT_EXCEEDED",
    "QUERY_WAS_CANCELLED",
    "TIMEOUT_EXCEEDED",
    "TOO_MANY_ROWS_OR_BYTES",
    "TOO_MANY_ROWS",
}


# HTTP statuses that mean "try again shortly" rather than a verdict on the SQL
# or the account.
TRANSIENT_HTTP_STATUSES = frozenset({429, 502, 503, 504})
# ClickHouse errors raised when the server cannot take or reach work right now.
TRANSIENT_CK_ERROR_NAMES = frozenset(
    {
        "TOO_MANY_SIMULTANEOUS_QUERIES",
        "NETWORK_ERROR",
        "SOCKET_TIMEOUT",
        "ALL_CONNECTION_TRIES_FAILED",
    }
)
# Safe to replay for a user query only when ClickHouse itself says it refused
# the query before running it. HTTP status alone (e.g. a gateway 503) is not
# evidence that the query never ran.
_CK_REJECTED_BEFORE_RUN_NAMES = frozenset({"TOO_MANY_SIMULTANEOUS_QUERIES"})


class QueryResponseTooLarge(Exception):
    pass


class ClickHouseErrorBodyUnreadable(Exception):
    """The HTTP error arrived but its body could not be read (connection dropped)."""

    def __init__(self, status: int) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status


def read_http_error_body(exc: HTTPError, limit: int) -> str | None:
    """Read an HTTP error body; None when the connection drops while reading.

    Reading happens inside an ``except HTTPError`` block, where a new exception
    would skip the sibling handlers, so read failures must not escape.
    """
    try:
        return exc.read(limit).decode("utf-8", errors="replace")
    except (OSError, ValueError, http.client.HTTPException):
        return None


def is_transient_clickhouse_http_error(status: int, message: str) -> bool:
    # Authentication/authorization verdicts win over anything in the body.
    if status in (401, 403):
        return False
    _, error_name = clickhouse_error_identity(message)
    if error_name in _POLICY_ERROR_NAMES:
        return False
    return status in TRANSIENT_HTTP_STATUSES or error_name in TRANSIENT_CK_ERROR_NAMES


def is_connection_not_established(exc: BaseException) -> bool:
    """True when the request certainly never reached the server."""
    reason = exc.reason if isinstance(exc, URLError) else exc
    return isinstance(reason, (ConnectionRefusedError, socket.gaierror))


def _query_rejected_before_run(message: str) -> bool:
    _, error_name = clickhouse_error_identity(message)
    return error_name in _CK_REJECTED_BEFORE_RUN_NAMES


class QueryExecutor(ABC):
    @abstractmethod
    def run(
        self,
        credential: ResolvedPrincipal,
        sql: str,
        timeout_seconds: int,
        max_rows: int | None = None,
    ) -> QueryResult:
        """Run a validated read-only query using the resolved user credential."""


class DryRunQueryExecutor(QueryExecutor):
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def run(
        self,
        credential: CredentialRef,
        sql: str,
        timeout_seconds: int,
        max_rows: int | None = None,
    ) -> QueryResult:
        started = time.perf_counter()
        return QueryResult(
            status=Status.SUCCESS,
            query_id=f"q_{uuid.uuid4().hex}",
            datasource=credential.datasource,
            sql=sql,
            columns=[
                ColumnMeta(
                    name="dry_run",
                    type="string",
                    description="查询已通过安全校验；当前执行器未连接真实数据源",
                )
            ],
            rows=[],
            row_count=0,
            truncated=False,
            execution_ms=int((time.perf_counter() - started) * 1000),
            quality_warnings=["当前使用 dry_run 执行器，未连接真实数据源"],
        )


class _ClickHouseHttpFailure(Exception):
    """An HTTP error whose body has already been read and sanitized."""

    def __init__(self, http_error: HTTPError, message: str) -> None:
        super().__init__(message)
        self.http_error = http_error
        self.message = message


@dataclass(frozen=True)
class ClickHouseJdbcTarget:
    endpoint: str
    database: str
    user: str
    password: str


class ClickHouseResponse(dict[str, Any]):
    responding_node: str | None


class _DirectTargetRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # A direct node request must keep its credentials on that endpoint.
        return None


_open_direct = build_opener(_DirectTargetRedirectHandler()).open


class TChouseCQueryExecutor(QueryExecutor):
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._slots = threading.BoundedSemaphore(settings.query_max_concurrency)

    def _execute_with_replay(self, *, target: ClickHouseJdbcTarget, replay: bool = True, **kwargs: Any) -> dict[str, Any]:
        """Run the query, replaying it only when it certainly never ran.

        Replays happen for a refused/unresolvable connection or an explicit
        TOO_MANY_SIMULTANEOUS_QUERIES answer from ClickHouse. Timeouts, resets and gateway
        errors are never replayed: the query may still be running.
        """
        attempts = self.settings.ck_transient_max_attempts if replay else 1
        for attempt in range(attempts):
            last = attempt + 1 >= attempts
            try:
                return execute_clickhouse_json(target=target, **kwargs)
            except HTTPError as exc:
                # ClickHouseErrorBodyUnreadable propagates: the server answered,
                # so the query may have run and must not be replayed.
                message = sanitize_clickhouse_error(exc, target.password)
                if last or not _query_rejected_before_run(message):
                    raise _ClickHouseHttpFailure(exc, message) from exc
            except URLError as exc:
                if last or not is_connection_not_established(exc):
                    raise
            time.sleep(self.settings.ck_retry_backoff_seconds * (attempt + 1))
        raise AssertionError("unreachable")

    def run(
        self,
        credential: CredentialRef,
        sql: str,
        timeout_seconds: float,
        max_rows: int | None = None,
        *,
        node_target: ClickHouseJdbcTarget | None = None,
    ) -> QueryResult:
        started = time.perf_counter()
        effective_max_rows = self.settings.max_rows if max_rows is None else max_rows
        if credential.datasource != "tchouse-c":
            return QueryResult(
                status=Status.ERROR,
                result_class=ResultClass.POLICY_ERROR,
                query_id=f"q_{uuid.uuid4().hex}",
                datasource=credential.datasource,
                sql=sql,
                execution_ms=_elapsed_ms(started),
                quality_warnings=["TChouseCQueryExecutor 仅支持 TChouse-C SELECT / SHOW"],
            )

        query_id = f"q_{uuid.uuid4().hex}"
        queue_timeout = self.settings.query_queue_wait_seconds
        if node_target is not None:
            queue_timeout = min(queue_timeout, timeout_seconds)
        if not self._slots.acquire(timeout=queue_timeout):
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message="TChouse-C 查询并发达到服务上限，请稍后重试",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_concurrency_limit",
                retryable=True,
            )
        try:
            target = node_target or parse_clickhouse_jdbc_url(credential.jdbc_url)
            if node_target is not None:
                timeout_seconds -= time.perf_counter() - started
                if timeout_seconds <= 0:
                    raise TimeoutError
            payload = self._execute_with_replay(
                target=target,
                replay=node_target is None,
                sql=sql,
                query_id=query_id,
                timeout_seconds=timeout_seconds,
                query_settings={
                    "max_execution_time": str(
                        min(max(1, int(timeout_seconds)), self.settings.query_timeout_seconds)
                    ),
                    "result_overflow_mode": "throw",
                    **({"max_result_rows": str(effective_max_rows)}
                       if effective_max_rows > 0 else {}),
                },
                max_response_bytes=self.settings.query_max_response_bytes,
                **({"direct_target": True} if node_target is not None else {}),
            )
        except QueryResponseTooLarge:
            return _error_result(
                started=started, credential=credential, query_id=query_id, sql=sql,
                message="数据库响应超过服务字节容量，未返回部分数据；请在 SQL 中汇总、缩小范围或使用导出",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_result_byte_limit_exceeded", retryable=False,
            )
        except _ClickHouseHttpFailure as failure:
            exc = failure.http_error
            message = failure.message
            error_code, error_name = clickhouse_error_identity(message)
            row_limit_exceeded = error_name in {"TOO_MANY_ROWS", "TOO_MANY_ROWS_OR_BYTES"} or (
                error_name is None and error_code == "ck_396"
            )
            is_policy_error = error_name in _POLICY_ERROR_NAMES
            is_resource_limit = error_name in _RESOURCE_LIMIT_ERROR_NAMES or row_limit_exceeded
            if row_limit_exceeded:
                message += "；查询结果超过容量，请在 SQL 中汇总、缩小查询范围或使用导出；未返回部分数据"
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message=message,
                result_class=(
                    ResultClass.POLICY_ERROR
                    if is_policy_error
                    else (
                        ResultClass.INCONCLUSIVE
                        if is_resource_limit
                        else ResultClass.CK_QUERY_ERROR
                    )
                ),
                error_code="query_result_row_limit_exceeded" if row_limit_exceeded else error_code or f"http_{exc.code}",
                error_name=error_name,
                retryable=not is_policy_error and not is_resource_limit,
            )
        except ClickHouseErrorBodyUnreadable:
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message="TChouse-C 返回错误时连接中断，结果完整性无法确认",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="datasource_response_interrupted",
                retryable=True,
            )
        except URLError as exc:
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message=f"TChouse-C 网络连接失败（{exc.reason.__class__.__name__}）",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="datasource_unreachable",
                retryable=True,
            )
        except TimeoutError:
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message="TChouse-C 查询超时，结果完整性无法确认",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_timeout",
                retryable=True,
            )
        except Exception as exc:  # noqa: BLE001 - executor must return a typed fail-closed result
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message="TChouse-C 查询执行失败，结果完整性无法确认",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_execution_failed",
                # Exception class only (never its text) to diagnose transport faults.
                error_name=exc.__class__.__name__,
                retryable=True,
            )
        finally:
            self._slots.release()
        rows = payload.get("data", [])
        meta = payload.get("meta", [])
        if node_target is not None and not _complete_node_response(rows, meta, payload.get("rows")):
            return _error_result(
                started=started, credential=credential, query_id=query_id, sql=sql,
                message="数据节点响应缺少完整的行或列信息",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_result_incomplete", retryable=False,
            )
        columns = [
            ColumnMeta(
                name=str(column.get("name")),
                type=str(column.get("type")),
            )
            for column in meta
        ]
        row_count = int(payload.get("rows", len(rows)))
        if effective_max_rows and max(len(rows), row_count) > effective_max_rows:
            return _error_result(
                started=started, credential=credential, query_id=query_id, sql=sql,
                message="查询结果超过服务行数容量，请在 SQL 中汇总或使用导出；未返回部分数据",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_result_row_limit_exceeded", retryable=False,
            )
        rows_before_limit_at_least = _optional_int(
            payload.get("rows_before_limit_at_least")
        )
        statistics = payload.get("statistics") or {}
        # SQL LIMIT semantics belong to DataMcpService, which knows whether the
        # limit came from the user or from a service safety bound. This layer
        # only detects an incomplete response payload.
        truncated = len(rows) < row_count
        if truncated:
            return _error_result(
                started=started,
                credential=credential,
                query_id=query_id,
                sql=sql,
                message="数据库返回的结果不完整，拒绝将部分数据作为完整查询结果",
                result_class=ResultClass.INCONCLUSIVE,
                error_code="query_result_incomplete",
                retryable=False,
            )

        return QueryResult(
            status=Status.SUCCESS,
            query_id=query_id,
            datasource=credential.datasource,
            sql=sql,
            columns=columns,
            rows=rows,
            row_count=row_count,
            responding_node=getattr(payload, "responding_node", None),
            rows_before_limit_at_least=rows_before_limit_at_least,
            read_rows=_optional_int(statistics.get("rows_read")),
            read_bytes=_optional_int(statistics.get("bytes_read")),
            truncated=truncated,
            execution_ms=_elapsed_ms(started),
            quality_warnings=[],
        )


def _complete_node_response(rows: Any, meta: Any, count: Any) -> bool:
    if not isinstance(rows, list) or not isinstance(meta, list) or not meta:
        return False
    if str(count) != str(len(rows)):
        return False
    if any(
        not isinstance(item, dict) or not isinstance(item.get("name"), str)
        or not isinstance(item.get("type"), str) for item in meta
    ):
        return False
    names = {item["name"] for item in meta}
    return len(names) == len(meta) and all(isinstance(row, dict) and row.keys() == names for row in rows)


def parse_clickhouse_jdbc_url(jdbc_url: str) -> ClickHouseJdbcTarget:
    raw_url = jdbc_url.removeprefix("jdbc:")
    options: dict[str, str] = {}
    if ";" in raw_url:
        raw_url, options_text = raw_url.split(";", maxsplit=1)
        for item in options_text.split(";"):
            if not item or "=" not in item:
                continue
            key, value = item.split("=", maxsplit=1)
            options[key.lower()] = value

    parsed = urlparse(raw_url)
    if parsed.scheme not in {"clickhouse", "http", "https"} or not parsed.hostname:
        raise ValueError(f"Invalid ClickHouse JDBC URL: {jdbc_url}")

    query_options = {key.lower(): value for key, value in parse_qsl(parsed.query)}
    options.update(query_options)
    user = options.get("user") or options.get("username")
    password = options.get("password") or options.get("pwd")
    if not user or password is None:
        raise ValueError("ClickHouse JDBC URL must include user and password")

    database = parsed.path.lstrip("/") or "default"
    scheme = "https" if parsed.scheme == "https" else "http"
    port = parsed.port or (8443 if scheme == "https" else 8123)
    endpoint = f"{scheme}://{parsed.hostname}:{port}/"
    return ClickHouseJdbcTarget(
        endpoint=endpoint,
        database=database,
        user=user,
        password=password,
    )


def execute_clickhouse_json(
    target: ClickHouseJdbcTarget,
    sql: str,
    query_id: str,
    timeout_seconds: float,
    query_settings: dict[str, str] | None = None,
    max_response_bytes: int = 64 * 1024 * 1024,
    *,
    direct_target: bool = False,
) -> dict[str, Any]:
    query = sql.strip().rstrip(";")
    if " format " not in f" {query.lower()} ":
        query = f"{query} FORMAT JSON"
    # Server-side read-only enforcement (defense-in-depth on top of the SQL guard and
    # the per-user DB grants). readonly=2 allows SELECT/SHOW and per-request setting
    # overrides but forbids INSERT/DDL, so a sqlglot parse gap can't turn into a write.
    params_dict = {
        "database": target.database,
        "query_id": query_id,
        "readonly": "2",
        # Preserve values before they cross Python/JavaScript JSON parsers. ClickHouse
        # Decimal and 64-bit integer values must arrive as decimal strings so the
        # isolated result Agent can perform exact fixed-point arithmetic.
        "output_format_json_quote_decimals": "1",
        "output_format_json_quote_64bit_integers": "1",
    }
    for key, value in (query_settings or {}).items():
        if key in {
            "max_execution_time",
            "max_result_rows",
            "result_overflow_mode",
        }:
            params_dict[key] = value
    params = urlencode(params_dict)
    # Credentials go in headers, never the URL query string, so they never land in
    # ClickHouse system.query_log or any intermediate proxy access log.
    request = Request(
        f"{target.endpoint}?{params}",
        data=query.encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "text/plain; charset=utf-8",
            "X-ClickHouse-User": target.user,
            "X-ClickHouse-Key": target.password,
        },
    )
    open_request = _open_direct if direct_target else urlopen
    with open_request(request, timeout=timeout_seconds) as response:
        body_bytes = response.read(max_response_bytes + 1)
        if len(body_bytes) > max_response_bytes:
            raise QueryResponseTooLarge()
        body = body_bytes.decode("utf-8")
        display_name = getattr(response, "headers", {}).get("X-ClickHouse-Server-Display-Name")
    # Defense in depth for an older/proxied ClickHouse that ignores the Decimal
    # quoting setting. This preserves the JSON token text instead of first
    # rounding it through Python float. The server-side quote settings above are
    # still authoritative for Decimal scale and 64-bit integer fidelity.
    payload = ClickHouseResponse(json.loads(body, parse_float=str))
    payload.responding_node = (
        display_name if isinstance(display_name, str)
        and re.fullmatch(r"[A-Za-z0-9_.:-]{1,255}", display_name) else None
    )
    return payload


def sanitize_clickhouse_error(exc: HTTPError, password: str) -> str:
    body = read_http_error_body(exc, 16 * 1024)
    if body is None:
        raise ClickHouseErrorBodyUnreadable(exc.code)
    if password:
        body = body.replace(password, "***")
    first_line = body.strip().splitlines()[0] if body.strip() else exc.reason
    return f"TChouse-C HTTP {exc.code}: {first_line}"


def _error_result(
    started: float,
    credential: CredentialRef,
    query_id: str,
    sql: str,
    message: str,
    result_class: ResultClass = ResultClass.CK_QUERY_ERROR,
    error_code: str | None = None,
    error_name: str | None = None,
    retryable: bool = False,
) -> QueryResult:
    return QueryResult(
        status=Status.ERROR,
        result_class=result_class,
        query_id=query_id,
        datasource=credential.datasource,
        sql=sql,
        execution_ms=_elapsed_ms(started),
        quality_warnings=[message],
        error_code=error_code,
        error_name=error_name,
        retryable=retryable,
    )


def clickhouse_error_identity(message: str) -> tuple[str | None, str | None]:
    code_match = _CK_CODE.search(message)
    name_match = _CK_NAME.search(message)
    return (
        f"ck_{code_match.group(1)}" if code_match else None,
        name_match.group(1) if name_match else None,
    )


def _optional_int(value: Any) -> int | None:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _elapsed_ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)

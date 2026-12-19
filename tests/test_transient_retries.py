"""Bounded retries for transient faults (metadata probe, DLC reads, ClickHouse)."""

import io
import socket
from urllib.error import HTTPError, URLError

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.datasources import dlc as dlc_module
from agent_data_mcp.datasources.dlc import (
    DlcApiError,
    DlcMetadataCatalog,
    DlcPrincipalResolver,
    DlcQueryExecutor,
)
from agent_data_mcp.db import query_executor
from agent_data_mcp.db.query_executor import TChouseCQueryExecutor
from agent_data_mcp.metadata import catalog as catalog_module
from agent_data_mcp.metadata.catalog import (
    MetadataAccessDenied,
    MetadataLookupError,
    TChouseCMetadataCatalog,
)
from agent_data_mcp.models.contracts import CredentialRef, Status, UserContext

from tests.test_dlc_datasource import FakeDlcClient, dlc_settings


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    sleeps = []
    monkeypatch.setattr(query_executor.time, "sleep", sleeps.append)
    monkeypatch.setattr(catalog_module.time, "sleep", sleeps.append)
    monkeypatch.setattr(dlc_module.time, "sleep", sleeps.append)
    return sleeps


def _http_error(code: int, body: str = "") -> HTTPError:
    return HTTPError("http://ck.example.invalid/", code, "err", {}, io.BytesIO(body.encode()))


class _DroppingBody(io.RawIOBase):
    """An error body whose connection drops while being read."""

    def readable(self):
        return True

    def readinto(self, buffer):
        raise ConnectionResetError("connection reset while reading body")


def _http_error_unreadable(code: int) -> HTTPError:
    return HTTPError("http://ck.example.invalid/", code, "err", {}, io.BufferedReader(_DroppingBody()))


def _ck_credential() -> CredentialRef:
    return CredentialRef(
        user_union_id="on_example_user",
        tchouse_account="demo_user",
        jdbc_url=(
            "jdbc:clickhouse://tchouse-c.example.invalid:8123/example_db;"
            "user=demo_user;password=demo_password"
        ),
        password_secret_ref="secret://demo",
        datasource="tchouse-c",
    )


def _scripted(outcomes):
    calls = []

    def fake(**kwargs):
        calls.append(kwargs)
        outcome = outcomes[min(len(calls), len(outcomes)) - 1]
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    return fake, calls


# --- TChouse-C metadata probe -------------------------------------------------


@pytest.mark.parametrize("status", [429, 502, 503, 504])
def test_metadata_probe_retries_transient_http_status(monkeypatch, status) -> None:
    fake, calls = _scripted([_http_error(status), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    table = TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())

    assert table is not None
    assert len(calls) == 2


def test_metadata_probe_reports_unavailable_not_denied_after_retries(monkeypatch) -> None:
    fake, calls = _scripted([_http_error(503)])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataLookupError):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 3


@pytest.mark.parametrize("status", [401, 403])
def test_metadata_probe_does_not_retry_auth_failures(monkeypatch, status) -> None:
    fake, calls = _scripted([_http_error(status), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataAccessDenied):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1


def test_metadata_probe_access_denied_verdict_is_not_retried(monkeypatch) -> None:
    body = "Code: 497. DB::Exception: demo_user: Not enough privileges. (ACCESS_DENIED)"
    fake, calls = _scripted([_http_error(500, body), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataAccessDenied):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1


def test_metadata_probe_retries_transient_clickhouse_error(monkeypatch) -> None:
    body = "Code: 202. DB::Exception: Too many simultaneous queries. (TOO_MANY_SIMULTANEOUS_QUERIES)"
    fake, calls = _scripted([_http_error(500, body), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    assert TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 2


def test_metadata_probe_retries_connection_failures(monkeypatch) -> None:
    fake, calls = _scripted(
        [URLError(ConnectionRefusedError()), TimeoutError("timed out"), {"data": []}]
    )
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    assert TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 3


def test_metadata_probe_cache_expires(monkeypatch) -> None:
    now = [1000.0]
    monkeypatch.setattr(catalog_module.time, "monotonic", lambda: now[0])
    fake, calls = _scripted([{"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)
    catalog = TChouseCMetadataCatalog(Settings())

    catalog.describe_table("analytics.t", _ck_credential())
    catalog.describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1
    now[0] += 301
    catalog.describe_table("analytics.t", _ck_credential())
    assert len(calls) == 2


def test_metadata_probe_cache_is_bounded(monkeypatch) -> None:
    monkeypatch.setattr(catalog_module, "METADATA_CACHE_MAX_ENTRIES", 2)
    fake, calls = _scripted([{"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)
    catalog = TChouseCMetadataCatalog(Settings())

    for name in ("analytics.a", "analytics.b", "analytics.c"):
        catalog.describe_table(name, _ck_credential())
    assert len(catalog._cache) == 2


# --- TChouse-C query executor -------------------------------------------------


def _run_query(monkeypatch, outcomes):
    fake, calls = _scripted(outcomes)
    monkeypatch.setattr(query_executor, "execute_clickhouse_json", fake)
    result = TChouseCQueryExecutor(Settings()).run(_ck_credential(), "SELECT 1", 30)
    return result, calls


OK_PAYLOAD = {"data": [{"x": 1}], "meta": [{"name": "x", "type": "UInt8"}], "rows": 1}


@pytest.mark.parametrize(
    "first",
    [URLError(ConnectionRefusedError()), URLError(socket.gaierror("no such host"))],
)
def test_query_replays_when_connection_never_established(monkeypatch, first) -> None:
    result, calls = _run_query(monkeypatch, [first, OK_PAYLOAD])

    assert result.status == Status.SUCCESS
    assert len(calls) == 2
    assert calls[0]["query_id"] == calls[1]["query_id"]


@pytest.mark.parametrize("status", [429, 503])
def test_query_status_alone_is_not_evidence_it_never_ran(monkeypatch, status) -> None:
    body = "Code: 159. DB::Exception: Timeout exceeded. (TIMEOUT_EXCEEDED)"
    result, calls = _run_query(monkeypatch, [_http_error(status, body), OK_PAYLOAD])

    assert result.status != Status.SUCCESS
    assert len(calls) == 1

    result, calls = _run_query(monkeypatch, [_http_error(status), OK_PAYLOAD])
    assert result.status != Status.SUCCESS
    assert len(calls) == 1


def test_query_replays_when_clickhouse_rejects_before_running(monkeypatch) -> None:
    body = "Code: 202. DB::Exception: Too many simultaneous queries. (TOO_MANY_SIMULTANEOUS_QUERIES)"
    result, calls = _run_query(monkeypatch, [_http_error(500, body), OK_PAYLOAD])

    assert result.status == Status.SUCCESS
    assert len(calls) == 2


@pytest.mark.parametrize(
    "failure",
    [
        TimeoutError("timed out"),
        URLError(TimeoutError("timed out")),
        URLError(ConnectionResetError()),
        _http_error(502),
        _http_error(504),
        _http_error(500, "Code: 159. DB::Exception: Timeout exceeded. (TIMEOUT_EXCEEDED)"),
    ],
)
def test_query_is_not_replayed_when_it_may_have_run(monkeypatch, failure) -> None:
    result, calls = _run_query(monkeypatch, [failure, OK_PAYLOAD])

    assert result.status != Status.SUCCESS
    assert len(calls) == 1


def test_query_replay_is_bounded(monkeypatch) -> None:
    result, calls = _run_query(monkeypatch, [URLError(ConnectionRefusedError())])

    assert result.error_code == "datasource_unreachable"
    assert len(calls) == 3


def test_query_rejected_http_error_keeps_sanitized_message(monkeypatch) -> None:
    body = "Code: 202. DB::Exception: demo_password (TOO_MANY_SIMULTANEOUS_QUERIES)"
    result, calls = _run_query(monkeypatch, [_http_error(500, body) for _ in range(3)])

    assert len(calls) == 3
    assert result.error_name == "TOO_MANY_SIMULTANEOUS_QUERIES"
    assert "demo_password" not in (result.quality_warnings[0] if result.quality_warnings else "")
    assert "demo_password" not in result.model_dump_json()


def test_unexpected_transport_error_records_class_name(monkeypatch) -> None:
    result, _ = _run_query(monkeypatch, [ValueError("secret detail")])

    assert result.error_code == "query_execution_failed"
    assert result.error_name == "ValueError"
    assert "secret detail" not in result.model_dump_json()


# --- DLC reads ------------------------------------------------------------------


class FlakyDlcClient(FakeDlcClient):
    """Fails selected actions with a retryable error a set number of times."""

    def __init__(self, failures: dict[str, int], *, retryable: bool = True, **kwargs) -> None:
        super().__init__(**kwargs)
        self.failures = dict(failures)
        self.retryable = retryable

    def call(self, action, payload, timeout=90):
        if self.failures.get(action, 0) > 0:
            self.failures[action] -= 1
            self.calls.append((action, payload, timeout))
            raise DlcApiError(
                "InternalError", "temporary", retryable=self.retryable, action=action
            )
        return super().call(action, payload, timeout)


def _principal(settings, client):
    return DlcPrincipalResolver(settings, FakeDlcClient()).resolve(UserContext(union_id="on_user"))


@pytest.mark.parametrize("action", ["DescribeTasks", "DescribeTaskResult"])
def test_dlc_retries_reads_of_the_same_task(tmp_path, action) -> None:
    settings = dlc_settings(tmp_path)
    client = FlakyDlcClient({action: 1})

    result = DlcQueryExecutor(settings, client).run(
        _principal(settings, client), "SELECT order_id FROM analytics.orders", 10
    )

    assert result.status == Status.SUCCESS
    actions = [name for name, _, _ in client.calls]
    assert actions.count("CreateTasks") == 1
    assert actions.count(action) == 2


def test_dlc_retry_of_second_page_keeps_cursor_and_rows(tmp_path) -> None:
    settings = dlc_settings(tmp_path)

    class PagedClient(FlakyDlcClient):
        def call(self, action, payload, timeout=90):
            if action == "DescribeTaskResult":
                self.calls.append((action, dict(payload), timeout))
                if payload["NextToken"] == "":
                    return {"TaskInfo": {
                        "ResultSchema": [{"Name": "order_id", "Type": "BIGINT"}],
                        "ResultSet": '[["1"]]', "NextToken": "page-2"}}
                if self.failures.get("page-2", 0) > 0:
                    self.failures["page-2"] -= 1
                    raise DlcApiError("InternalError", "temporary", retryable=True, action=action)
                return {"TaskInfo": {
                    "ResultSchema": [{"Name": "order_id", "Type": "BIGINT"}],
                    "ResultSet": '[["2"]]', "NextToken": ""}}
            return super().call(action, payload, timeout)

    client = PagedClient({"page-2": 1})
    result = DlcQueryExecutor(settings, client).run(
        _principal(settings, client), "SELECT order_id FROM analytics.orders", 10
    )

    assert result.status == Status.SUCCESS
    assert result.rows == [{"order_id": "1"}, {"order_id": "2"}]
    tokens = [p["NextToken"] for name, p, _ in client.calls if name == "DescribeTaskResult"]
    assert tokens == ["", "page-2", "page-2"]
    assert [name for name, _, _ in client.calls].count("CreateTasks") == 1


def test_dlc_create_is_never_retried(tmp_path) -> None:
    settings = dlc_settings(tmp_path)
    client = FlakyDlcClient({"CreateTasks": 1})

    result = DlcQueryExecutor(settings, client).run(
        _principal(settings, client), "SELECT order_id FROM analytics.orders", 10
    )

    assert result.status != Status.SUCCESS
    assert [name for name, _, _ in client.calls].count("CreateTasks") == 1


def test_dlc_abandoned_task_is_cancelled(tmp_path) -> None:
    settings = dlc_settings(tmp_path)

    class CancelTrackingClient(FlakyDlcClient):
        def call(self, action, payload, timeout=90):
            if action == "CancelTask":
                self.calls.append((action, payload, timeout))
                return {}
            return super().call(action, payload, timeout)

    client = CancelTrackingClient({"DescribeTasks": 5})
    result = DlcQueryExecutor(settings, client).run(
        _principal(settings, client), "SELECT order_id FROM analytics.orders", 10
    )

    assert result.status != Status.SUCCESS
    actions = [name for name, _, _ in client.calls]
    assert actions.count("DescribeTasks") == settings.dlc_api_max_attempts
    assert actions[-1] == "CancelTask"


def test_dlc_non_retryable_read_error_is_not_retried(tmp_path) -> None:
    settings = dlc_settings(tmp_path)
    client = FlakyDlcClient({"DescribeTaskResult": 1}, retryable=False)
    client.call = _with_cancel(client.call, client)

    result = DlcQueryExecutor(settings, client).run(
        _principal(settings, client), "SELECT order_id FROM analytics.orders", 10
    )

    assert result.status != Status.SUCCESS
    assert [name for name, _, _ in client.calls].count("DescribeTaskResult") == 1


def _with_cancel(call, client):
    def wrapped(action, payload, timeout=90):
        if action == "CancelTask":
            client.calls.append((action, payload, timeout))
            return {}
        return call(action, payload, timeout)

    return wrapped


@pytest.mark.parametrize("action", ["DescribeTable", "DescribeDMSTables"])
def test_dlc_metadata_reads_are_retried(tmp_path, action) -> None:
    settings = dlc_settings(tmp_path)
    client = FlakyDlcClient({action: 1})
    catalog = DlcMetadataCatalog(settings, client)
    principal = _principal(settings, client)

    if action == "DescribeTable":
        assert catalog.describe_table("analytics.orders", principal) is not None
    else:
        assert catalog.suggest_tables("昨天样例地点数据量", limit=5, credential=principal)
    assert [name for name, _, _ in client.calls].count(action) == 2


def test_dlc_metadata_read_failure_after_retries_is_lookup_error(tmp_path) -> None:
    settings = dlc_settings(tmp_path)
    client = FlakyDlcClient({"DescribeTable": 5})

    with pytest.raises(MetadataLookupError):
        DlcMetadataCatalog(settings, client).describe_table(
            "analytics.orders", _principal(settings, client)
        )
    assert [n for n, _, _ in client.calls].count("DescribeTable") == settings.dlc_api_max_attempts


@pytest.mark.parametrize("status,retryable", [(503, True), (429, True), (403, False)])
def test_signer_transient_http_status_is_retryable(tmp_path, monkeypatch, status, retryable) -> None:
    token = tmp_path / "token"
    token.write_text("t", encoding="utf-8")
    settings = dlc_settings(tmp_path).model_copy(
        update={"dlc_signer_url": "http://signer.example.invalid", "dlc_signer_token_file": token}
    )
    client = dlc_module.DlcApiClient(settings)

    def fail(request, timeout):
        raise _http_error(status)

    monkeypatch.setattr(dlc_module, "urlopen", fail)
    with pytest.raises(DlcApiError) as raised:
        client.call("DescribeTable", {})
    assert raised.value.retryable is retryable


# --- error body lost mid-read -----------------------------------------------------


def test_query_error_body_lost_is_structured_and_not_replayed(monkeypatch) -> None:
    result, calls = _run_query(monkeypatch, [_http_error_unreadable(503), OK_PAYLOAD])

    assert result.status != Status.SUCCESS
    assert result.error_code == "datasource_response_interrupted"
    assert len(calls) == 1


def test_metadata_probe_error_body_lost_is_retried(monkeypatch) -> None:
    fake, calls = _scripted([_http_error_unreadable(500), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    assert TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 2


def test_metadata_probe_error_body_lost_ends_as_lookup_error(monkeypatch) -> None:
    fake, calls = _scripted([_http_error_unreadable(500) for _ in range(3)])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataLookupError):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 3


def test_metadata_probe_auth_failure_with_lost_body_is_denied(monkeypatch) -> None:
    fake, calls = _scripted([_http_error_unreadable(403), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataAccessDenied):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1


@pytest.mark.parametrize("status", [401, 403])
def test_metadata_auth_status_wins_over_transient_body(monkeypatch, status) -> None:
    body = "Code: 210. DB::Exception: Connection reset. (NETWORK_ERROR)"
    fake, calls = _scripted([_http_error(status, body), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataAccessDenied):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1


def test_metadata_policy_verdict_wins_over_gateway_status(monkeypatch) -> None:
    body = "Code: 497. DB::Exception: Not enough privileges. (ACCESS_DENIED)"
    fake, calls = _scripted([_http_error(503, body), {"data": []}])
    monkeypatch.setattr(catalog_module, "execute_clickhouse_json", fake)

    with pytest.raises(MetadataAccessDenied):
        TChouseCMetadataCatalog(Settings()).describe_table("analytics.t", _ck_credential())
    assert len(calls) == 1


# --- DLC deadline ------------------------------------------------------------------


class _Clock:
    def __init__(self) -> None:
        self.now = 100.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def test_dlc_read_never_exceeds_deadline(monkeypatch) -> None:
    clock = _Clock()
    monkeypatch.setattr(dlc_module.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(dlc_module.time, "sleep", clock.sleep)
    timeouts = []

    class SlowFlaky:
        def call(self, action, payload, timeout=90):
            timeouts.append(timeout)
            clock.now += 2.5
            raise DlcApiError("InternalError", "temporary", retryable=True, action=action)

    deadline = clock.now + 3
    with pytest.raises(DlcApiError):
        dlc_module.call_dlc_read(SlowFlaky(), "DescribeTasks", {}, attempts=3, deadline=deadline)

    assert timeouts[0] == 3
    # Second try gets exactly what is left (0.3s), never a 1-second floor.
    assert timeouts[1] == pytest.approx(0.3)
    assert all(t > 0 for t in timeouts)
    assert len(timeouts) == 2


def test_dlc_read_stops_when_deadline_passed_before_retry(monkeypatch) -> None:
    clock = _Clock()
    monkeypatch.setattr(dlc_module.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(dlc_module.time, "sleep", clock.sleep)
    calls = []

    class VerySlow:
        def call(self, action, payload, timeout=90):
            calls.append(timeout)
            clock.now += 5
            raise DlcApiError("InternalError", "temporary", retryable=True, action=action)

    with pytest.raises(DlcApiError) as raised:
        dlc_module.call_dlc_read(
            VerySlow(), "DescribeTaskResult", {}, attempts=3, deadline=clock.now + 3
        )
    assert len(calls) == 1
    assert raised.value.code == "InternalError"

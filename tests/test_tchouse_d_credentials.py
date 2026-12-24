import pytest
from pydantic import SecretStr

from agent_data_mcp.config import Settings
from agent_data_mcp.credentials.base import (
    CredentialConfigurationMissing,
    CredentialMappingUnavailable,
    UnsupportedCredentialDatasource,
)
from agent_data_mcp.credentials.tchouse_d import (
    TChouseDCredentialResolver,
    build_mysql_jdbc_url,
    build_tchouse_c_jdbc_url,
    parse_jdbc_mysql_url,
)
from agent_data_mcp.models.contracts import UserContext, mask_jdbc_url


TCHOUSE_C_JDBC_BASE_URL = "jdbc:clickhouse://tchouse-c.example.invalid:8123/example_db"
TCHOUSE_D_JDBC_URL = "jdbc:mysql://tchouse-d.example.invalid:9030/example_db"
TCHOUSE_D_CREDENTIAL_SQL = (
    "SELECT account AS tchouse_account, password_ref AS tchouse_password "
    "FROM credential_mapping WHERE union_id = %s LIMIT 1"
)


def _resolver_settings() -> Settings:
    return Settings(
        CREDENTIAL_PROVIDER="tchouse_d",
        TCHOUSE_C_JDBC_BASE_URL=TCHOUSE_C_JDBC_BASE_URL,
        TCHOUSE_D_JDBC_URL=TCHOUSE_D_JDBC_URL,
        TCHOUSE_D_USERNAME="resolver_user",
        TCHOUSE_D_PASSWORD=SecretStr("resolver_password"),
        TCHOUSE_D_CREDENTIAL_SQL=TCHOUSE_D_CREDENTIAL_SQL,
    )


def test_parse_jdbc_mysql_url() -> None:
    target = parse_jdbc_mysql_url(TCHOUSE_D_JDBC_URL)

    assert target.host == "tchouse-d.example.invalid"
    assert target.port == 9030
    assert target.database == "example_db"


def test_build_tchouse_c_jdbc_url_and_mask_password() -> None:
    jdbc_url = build_tchouse_c_jdbc_url(
        TCHOUSE_C_JDBC_BASE_URL,
        "agent_user",
        "secret_password",
    )

    assert jdbc_url == (
        "jdbc:clickhouse://tchouse-c.example.invalid:8123/example_db;"
        "user=agent_user;password=secret_password"
    )
    assert mask_jdbc_url(jdbc_url).endswith("user=agent_user;password=***")


def test_build_mysql_jdbc_url_and_mask_password() -> None:
    jdbc_url = build_mysql_jdbc_url(
        TCHOUSE_D_JDBC_URL,
        "resolver_user",
        "resolver_password",
    )

    assert jdbc_url == (
        "jdbc:mysql://tchouse-d.example.invalid:9030/example_db?"
        "user=resolver_user&password=resolver_password"
    )
    assert mask_jdbc_url(jdbc_url).endswith("user=resolver_user&password=***")


def test_resolves_configured_tchouse_d_credential() -> None:
    settings = _resolver_settings()
    resolver = TChouseDCredentialResolver(settings)

    credential = resolver.resolve(
        UserContext(union_id="on_test", feishu_user_id="ou_test"),
        datasource="tchouse-d",
    )

    assert credential is not None
    assert credential.user_union_id == "on_test"
    assert credential.datasource == "tchouse-d"
    assert credential.tchouse_account == "resolver_user"
    assert credential.password_secret_ref == "settings://TCHOUSE_D_PASSWORD"


def test_accepts_configured_credential_sql_aliases(monkeypatch) -> None:
    settings = _resolver_settings()
    resolver = TChouseDCredentialResolver(settings)
    connect_options = {}

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def execute(self, sql, params):
            assert "union_id = %s" in sql
            assert params == ("on_test",)

        def fetchone(self):
            return {"tchouse_account": "agent_user", "tchouse_password": "agent_password"}

    class FakeConnection:
        def cursor(self):
            return FakeCursor()

        def close(self):
            pass

    import pymysql

    def connect(**kwargs):
        connect_options.update(kwargs)
        return FakeConnection()

    monkeypatch.setattr(pymysql, "connect", connect)

    credential = resolver.resolve(
        UserContext(union_id="on_test", feishu_user_id="ou_test"),
        datasource="tchouse-c",
    )

    assert credential is not None
    assert credential.user_union_id == "on_test"
    assert credential.user_email is None
    assert credential.tchouse_account == "agent_user"
    assert "user=agent_user;password=agent_password" in credential.jdbc_url
    assert "connect_timeout" not in connect_options
    assert "read_timeout" not in connect_options
    assert "write_timeout" not in connect_options


def test_raises_specific_error_when_union_id_mapping_missing(monkeypatch) -> None:
    settings = _resolver_settings()
    resolver = TChouseDCredentialResolver(settings)

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def execute(self, sql, params):
            assert params == ("on_missing",)

        def fetchone(self):
            return None

    class FakeConnection:
        def cursor(self):
            return FakeCursor()

        def close(self):
            pass

    import pymysql

    monkeypatch.setattr(pymysql, "connect", lambda **kwargs: FakeConnection())

    with pytest.raises(CredentialMappingUnavailable):
        resolver.resolve(
            UserContext(union_id="on_missing", feishu_user_id="ou_missing"),
            datasource="tchouse-c",
        )


def test_raises_specific_error_when_configured_credential_is_missing() -> None:
    settings = Settings(
        CREDENTIAL_PROVIDER="tchouse_d",
        TCHOUSE_C_JDBC_BASE_URL=TCHOUSE_C_JDBC_BASE_URL,
        TCHOUSE_D_JDBC_URL=TCHOUSE_D_JDBC_URL,
        TCHOUSE_D_USERNAME="",
        TCHOUSE_D_PASSWORD=SecretStr(""),
        TCHOUSE_D_CREDENTIAL_SQL=TCHOUSE_D_CREDENTIAL_SQL,
    )
    resolver = TChouseDCredentialResolver(settings)

    with pytest.raises(CredentialConfigurationMissing):
        resolver.resolve(
            UserContext(union_id="on_test", feishu_user_id="ou_test"),
            datasource="tchouse-d",
        )


def test_raises_specific_error_when_credential_sql_is_missing() -> None:
    settings = Settings(
        CREDENTIAL_PROVIDER="tchouse_d",
        TCHOUSE_C_JDBC_BASE_URL=TCHOUSE_C_JDBC_BASE_URL,
        TCHOUSE_D_JDBC_URL=TCHOUSE_D_JDBC_URL,
        TCHOUSE_D_USERNAME="resolver_user",
        TCHOUSE_D_PASSWORD=SecretStr("resolver_password"),
        TCHOUSE_D_CREDENTIAL_SQL="",
    )
    resolver = TChouseDCredentialResolver(settings)

    with pytest.raises(CredentialConfigurationMissing):
        resolver.resolve(
            UserContext(union_id="on_test", feishu_user_id="ou_test"),
            datasource="tchouse-c",
        )


def test_raises_specific_error_for_unsupported_datasource() -> None:
    resolver = TChouseDCredentialResolver(_resolver_settings())

    with pytest.raises(UnsupportedCredentialDatasource):
        resolver.resolve(
            UserContext(union_id="on_test", feishu_user_id="ou_test"),
            datasource="unknown-source",
        )


class _MappingConnection:
    def __init__(self, row):
        self.row = row

    def cursor(self):
        row = self.row

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

            def execute(self, sql, params):
                pass

            def fetchone(self):
                return row

        return Cursor()

    def close(self):
        pass


def _scripted_connect(monkeypatch, outcomes):
    """Patch pymysql.connect to raise or return per call, in order."""
    import pymysql

    calls = []

    def connect(**kwargs):
        calls.append(kwargs)
        outcome = outcomes[min(len(calls), len(outcomes)) - 1]
        if isinstance(outcome, BaseException):
            raise outcome
        return _MappingConnection(outcome)

    monkeypatch.setattr(pymysql, "connect", connect)
    return calls


def _no_sleep(monkeypatch):
    from agent_data_mcp.credentials import tchouse_d

    sleeps = []
    monkeypatch.setattr(tchouse_d.time, "sleep", sleeps.append)
    return sleeps


def _fallback_settings(ttl: int = 600) -> Settings:
    return _resolver_settings().model_copy(
        update={"tchouse_d_mapping_fallback_ttl_seconds": ttl}
    )


MAPPING_ROW = {"tchouse_account": "agent_user", "tchouse_password": "agent_password"}
USER = UserContext(union_id="on_test", feishu_user_id="ou_test")


def _lost_connection():
    import pymysql

    return pymysql.err.OperationalError(2013, "Lost connection to MySQL server during query")


def test_retries_transient_connection_error_then_succeeds(monkeypatch) -> None:
    resolver = TChouseDCredentialResolver(_resolver_settings())
    sleeps = _no_sleep(monkeypatch)
    calls = _scripted_connect(monkeypatch, [_lost_connection(), MAPPING_ROW])

    credential = resolver.resolve(USER, datasource="tchouse-c")

    assert credential is not None
    assert credential.tchouse_account == "agent_user"
    assert len(calls) == 2
    assert sleeps == [1.0]


def test_raises_retryable_backend_error_after_retries_exhausted(monkeypatch) -> None:
    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_resolver_settings())
    sleeps = _no_sleep(monkeypatch)
    calls = _scripted_connect(monkeypatch, [_lost_connection()])

    with pytest.raises(CredentialBackendUnavailable) as raised:
        resolver.resolve(USER, datasource="tchouse-c")

    assert raised.value.backend_code == "tchouse_d_connection_failed"
    assert raised.value.retryable is True
    assert raised.value.operation == "credential_mapping_lookup"
    assert "agent_password" not in str(raised.value)
    assert len(calls) == 3
    assert sleeps == [1.0, 2.0]


def test_does_not_retry_non_connection_mysql_error(monkeypatch) -> None:
    import pymysql

    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_resolver_settings())
    _no_sleep(monkeypatch)
    calls = _scripted_connect(
        monkeypatch, [pymysql.err.OperationalError(1045, "Access denied"), MAPPING_ROW]
    )

    with pytest.raises(CredentialBackendUnavailable) as raised:
        resolver.resolve(USER, datasource="tchouse-c")

    assert raised.value.backend_code == "tchouse_d_query_failed"
    assert raised.value.retryable is False
    assert len(calls) == 1


def test_uses_recent_mapping_only_when_backend_unreachable(monkeypatch) -> None:
    resolver = TChouseDCredentialResolver(_fallback_settings())
    _no_sleep(monkeypatch)
    calls = _scripted_connect(
        monkeypatch,
        [
            MAPPING_ROW,
            {"tchouse_account": "rotated_user", "tchouse_password": "rotated_password"},
            _lost_connection(),
        ],
    )

    assert resolver.resolve(USER, datasource="tchouse-c").tchouse_account == "agent_user"
    # A live lookup always wins over the remembered mapping.
    assert resolver.resolve(USER, datasource="tchouse-c").tchouse_account == "rotated_user"
    # Backend down: fall back to the most recent successful lookup.
    credential = resolver.resolve(USER, datasource="tchouse-c")
    assert credential.tchouse_account == "rotated_user"
    assert "password=rotated_password" in credential.jdbc_url
    assert len(calls) == 5


def test_fallback_expires_and_respects_removed_mapping(monkeypatch) -> None:
    from agent_data_mcp.credentials import tchouse_d
    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_fallback_settings())
    _no_sleep(monkeypatch)
    now = [1000.0]
    monkeypatch.setattr(tchouse_d.time, "monotonic", lambda: now[0])

    _scripted_connect(monkeypatch, [MAPPING_ROW, _lost_connection()])
    resolver.resolve(USER, datasource="tchouse-c")
    now[0] += 601
    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")

    # A mapping removed in TChouse-D must not come back from the fallback.
    _scripted_connect(monkeypatch, [MAPPING_ROW, None, _lost_connection()])
    resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialMappingUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")


def test_fallback_can_be_disabled(monkeypatch) -> None:
    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    settings = _resolver_settings().model_copy(
        update={"tchouse_d_mapping_fallback_ttl_seconds": 0, "tchouse_d_connect_retries": 0}
    )
    resolver = TChouseDCredentialResolver(settings)
    calls = _scripted_connect(monkeypatch, [MAPPING_ROW, _lost_connection()])

    resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")
    assert len(calls) == 2


def test_passes_optional_client_timeouts(monkeypatch) -> None:
    settings = _resolver_settings().model_copy(
        update={
            "tchouse_d_connect_timeout_seconds": 5.0,
            "tchouse_d_read_timeout_seconds": 10.0,
        }
    )
    resolver = TChouseDCredentialResolver(settings)
    calls = _scripted_connect(monkeypatch, [MAPPING_ROW])

    resolver.resolve(USER, datasource="tchouse-c")

    assert calls[0]["connect_timeout"] == 5.0
    assert calls[0]["read_timeout"] == 10.0
    assert "write_timeout" not in calls[0]


def test_fallback_is_off_by_default(monkeypatch) -> None:
    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    assert _resolver_settings().tchouse_d_mapping_fallback_ttl_seconds == 0
    resolver = TChouseDCredentialResolver(_resolver_settings())
    _no_sleep(monkeypatch)
    _scripted_connect(monkeypatch, [MAPPING_ROW, _lost_connection()])

    resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")


def test_older_lookup_cannot_restore_revoked_mapping(monkeypatch) -> None:
    """An older lookup that returns after a newer 'no mapping' must not write back."""
    import threading

    import pymysql

    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_fallback_settings())
    _no_sleep(monkeypatch)
    old_connected = threading.Event()
    release_old = threading.Event()
    calls = []

    def connect(**kwargs):
        calls.append(kwargs)
        n = len(calls)
        if n == 1:  # old lookup: blocks, then returns the stale mapping
            old_connected.set()
            release_old.wait(5)
            return _MappingConnection(MAPPING_ROW)
        if n == 2:  # newer lookup: mapping has been removed
            return _MappingConnection(None)
        raise _lost_connection()

    monkeypatch.setattr(pymysql, "connect", connect)

    old = threading.Thread(target=lambda: resolver.resolve(USER, datasource="tchouse-c"))
    old.start()
    assert old_connected.wait(5)
    with pytest.raises(CredentialMappingUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")
    release_old.set()
    old.join(5)

    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")


def test_fallback_eviction_blocks_older_writers(monkeypatch) -> None:
    from agent_data_mcp.credentials import tchouse_d

    monkeypatch.setattr(tchouse_d, "MAPPING_FALLBACK_MAX_ENTRIES", 1)
    resolver = TChouseDCredentialResolver(_fallback_settings())
    stale_seq = resolver._next_lookup_seq()
    resolver._fallback_record("on_a", resolver._next_lookup_seq(), 0.0, None)
    resolver._fallback_record("on_b", resolver._next_lookup_seq(), 0.0, ("b", "p", None))
    # on_a's removal was evicted; an older lookup must not recreate it.
    resolver._fallback_record("on_a", stale_seq, 0.0, ("a", "p", None))
    assert "on_a" not in resolver._fallback


def test_older_success_cannot_overwrite_newer_rotation() -> None:
    resolver = TChouseDCredentialResolver(_fallback_settings())
    older = resolver._next_lookup_seq()
    newer = resolver._next_lookup_seq()
    resolver._fallback_record("on_test", newer, 0.0, ("rotated_user", "new", None))
    resolver._fallback_record("on_test", older, 0.0, ("agent_user", "old", None))
    assert resolver._fallback["on_test"][2] == ("rotated_user", "new", None)


def test_row_without_password_invalidates_fallback(monkeypatch) -> None:
    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_fallback_settings())
    _no_sleep(monkeypatch)
    _scripted_connect(
        monkeypatch,
        [MAPPING_ROW, {"tchouse_account": "agent_user", "tchouse_password": None},
         _lost_connection()],
    )
    resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(ValueError):
        resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialBackendUnavailable):
        resolver.resolve(USER, datasource="tchouse-c")


def test_programming_error_becomes_structured_non_retryable(monkeypatch) -> None:
    import pymysql

    from agent_data_mcp.credentials.base import CredentialBackendUnavailable

    resolver = TChouseDCredentialResolver(_fallback_settings())
    _no_sleep(monkeypatch)
    calls = _scripted_connect(
        monkeypatch,
        [MAPPING_ROW, pymysql.err.ProgrammingError(1146, "Table doesn't exist")],
    )
    resolver.resolve(USER, datasource="tchouse-c")
    with pytest.raises(CredentialBackendUnavailable) as raised:
        resolver.resolve(USER, datasource="tchouse-c")
    assert raised.value.backend_code == "tchouse_d_query_failed"
    assert raised.value.retryable is False
    # Not a connection failure: no retry and no fallback to the old mapping.
    assert len(calls) == 2


def test_unique_audit_mapping_detects_multiple_rows_without_changing_normal_resolution(monkeypatch):
    import pymysql

    from agent_data_mcp.credentials.base import CredentialMappingAmbiguous

    def connect(**kwargs):
        from contextlib import nullcontext

        class MappingCursor:
            def execute(self, sql, params):
                assert params == ("on_test",)
                self.rows = iter([
                    {"account": "sample_first", "pwd": "synthetic-first"},
                    {"account": "sample_second", "pwd": "synthetic-second"},
                ])

            def fetchone(self):
                return next(self.rows, None)

        class Connection:
            def cursor(self):
                return nullcontext(MappingCursor())

            def close(self):
                pass

        return Connection()

    monkeypatch.setattr(pymysql, "connect", connect)
    settings = _resolver_settings()
    user = UserContext(union_id="on_test")
    with pytest.raises(CredentialConfigurationMissing, match="ambiguous_mapping_cannot_be_checked"):
        TChouseDCredentialResolver(settings).resolve_unique(user)
    settings.tchouse_d_credential_sql = TCHOUSE_D_CREDENTIAL_SQL.removesuffix(" LIMIT 1")
    resolver = TChouseDCredentialResolver(settings)
    with pytest.raises(CredentialMappingAmbiguous, match="ambiguous_account"):
        resolver.resolve_unique(user)
    assert resolver.resolve(user).tchouse_account == "sample_first"

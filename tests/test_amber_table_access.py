from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from dataclasses import replace

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient

from agent_data_mcp.credentials.base import (
    CredentialBackendUnavailable,
    CredentialMappingAmbiguous,
    CredentialMappingUnavailable,
)
from agent_data_mcp.credentials.tchouse_d import TChouseDCredentialResolver
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.extensions.amber.api import AmberRuntime, amber_app, get_amber_runtime
from agent_data_mcp.extensions.amber.auth import AmberAuthError
from agent_data_mcp.models.contracts import CredentialRef
from tests.amber_helpers import sign_token
from tests.test_amber_api import build_runtime

AUDIENCE = "demo-table-access"
TABLE = "示例库.样例表"
BODY = {"people": ["on_demo_target"], "tables": [TABLE]}


@pytest.fixture
def access_api(tmp_path, monkeypatch):
    setup, service, key, kid = build_runtime(tmp_path)
    settings = setup.settings.model_copy(update={
        "amber_access_audience": AUDIENCE,
        "access_audit_allowed_union_ids": "on_test_user",
        "amber_schedule_max_runs_per_minute": 1,
    })
    resolver = TChouseDCredentialResolver(settings)
    lookups = []
    observed = []

    def resolve(user):
        lookups.append(user.union_id)
        if user.union_id == "on_demo_missing":
            raise CredentialMappingUnavailable("tchouse-c")
        if user.union_id == "on_demo_ambiguous":
            raise CredentialMappingAmbiguous("ambiguous_account")
        if user.union_id == "on_demo_unavailable":
            raise CredentialBackendUnavailable("synthetic_backend_failure")
        return CredentialRef(
            user_union_id=user.union_id, tchouse_account=f"acct_{user.union_id}",
            password_secret_ref="synthetic", jdbc_url="synthetic-credential",
        )

    class CatalogAuditor:
        def table_access(self, *, accounts, tables):
            observed.append((accounts, tables))
            return {
                account: {table: {"access": "missing", "missing": [table]} for table in tables}
                for account in accounts
            }

    def factory(caller):
        assert caller.user_union_id == "on_test_user"
        return CatalogAuditor()

    monkeypatch.setattr(resolver, "resolve_unique", resolve)
    monkeypatch.setattr(resolver, "resolve_unique_account", lambda user: resolve(user).tchouse_account)
    service.container = replace(build_container(settings), credentials=resolver, access_auditor_factory=factory)
    runtime = AmberRuntime(settings, service=service)
    rate_limit = runtime.state.consume_rate_limit
    monkeypatch.setattr(
        runtime.state, "consume_rate_limit", lambda claims, **options: rate_limit(claims, now=120, **options)
    )
    monkeypatch.setitem(amber_app.dependency_overrides, get_amber_runtime, lambda: runtime)
    with TestClient(amber_app) as client:
        def post(body=BODY, *, url="/amber/table-access", **claims):
            token = sign_token(key, kid, overrides={"aud": AUDIENCE, "channel": "schedule", **claims})
            return client.post(url, json=body, headers={"Authorization": f"Amber {token}"})

        yield post, runtime, service, lookups, observed


def test_table_access_route_is_off_by_default_and_requires_distinct_audience(tmp_path, monkeypatch):
    runtime, service, key, kid = build_runtime(tmp_path)
    monkeypatch.setitem(amber_app.dependency_overrides, get_amber_runtime, lambda: runtime)
    token = sign_token(key, kid)
    with TestClient(amber_app) as client:
        assert client.post(
            "/amber/table-access", json=BODY, headers={"Authorization": f"Amber {token}"},
        ).status_code == 404
    settings = runtime.settings.model_copy(update={"amber_access_audience": runtime.settings.amber_audience})
    with pytest.raises(AmberAuthError, match="amber_access_audience_must_differ"):
        AmberRuntime(settings, service=service)


def test_table_access_requires_own_audience_allowlisted_scheduled_identity_and_strict_body(access_api):
    post, _, service, lookups, observed = access_api
    assert post(aud="data-mcp").status_code == 401
    assert post({"sql": "SELECT 1"}, url="/amber/query").status_code == 401
    assert post(sub="on_demo_other").status_code == 401
    assert post(channel="schedule.trial").status_code == 401
    assert post(channel="bot").status_code == 401
    assert post({**BODY, "account": "another"}).status_code == 422
    assert post({**BODY, "tables": ["unqualified"]}).status_code == 422
    assert post({**BODY, "people": ["ou_demo_target"]}).status_code == 422
    assert post({**BODY, "people": ["on_demo_target"] * 51}).status_code == 422
    assert post({**BODY, "tables": []}).status_code == 422
    assert service.calls == [] and lookups == [] and observed == []


def test_table_access_uses_unique_mappings_records_encrypted_scope_and_limits_calls(access_api):
    post, runtime, service, lookups, observed = access_api
    people = ["on_demo_target", "on_demo_missing", "on_demo_ambiguous", "on_demo_unavailable"]
    response = post({"people": people, "tables": [TABLE]}, jti="lookup_one")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "success"
    assert payload["scope"] == "configured_cluster"
    assert payload["people"] == {
        "on_demo_target": {
            "account": "acct_on_demo_target", "tables": {TABLE: {"access": "missing", "missing": [TABLE]}},
        },
        "on_demo_missing": {"error": "no_account"},
        "on_demo_ambiguous": {"error": "ambiguous_account"},
        "on_demo_unavailable": {"error": "account_lookup_unavailable"},
    }
    assert post(jti="lookup_one").status_code == 409
    assert post(
        {"sql": "SELECT 1"}, url="/amber/query", jti="lookup_one", aud="data-mcp",
    ).status_code == 409
    # New tokens sharing a run id still consume the audit call budget.
    assert post(jti="lookup_two").status_code == 429
    assert lookups == ["on_test_user", *people]
    assert observed == [(["acct_on_demo_target"], [TABLE])]
    assert service.calls == []
    with closing(sqlite3.connect(runtime.state.database)) as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT * FROM amber_table_access_audit WHERE audit_id = ?", (payload["amber_audit_id"],),
        ).fetchone()
        assert row["status"] == "inconclusive"
        assert row["error_code"] == "table_access_incomplete"
        assert conn.execute("SELECT count(*) FROM amber_sql_audit").fetchone()[0] == 0
        assert conn.execute(
            "SELECT count(*) FROM amber_table_access_audit WHERE status = 'rejected'"
        ).fetchone()[0] == 1
    aad = json.dumps({
        "audit_id": row["audit_id"], "audience": row["audience"], "union_id": row["union_id"],
        "command": row["command_id"], "revision": row["revision"], "run": row["run_id"],
        "jti_ref": row["jti_ref"], "request_sha256": row["request_sha256"],
    }, sort_keys=True, separators=(",", ":")).encode()
    decoded = AESGCM(runtime.state.audit_key).decrypt(row["nonce"], row["encrypted_request"], aad)
    assert json.loads(decoded) == {"people": people, "tables": [TABLE]}
    assert TABLE.encode() not in runtime.state.database.read_bytes()
    assert b"synthetic-credential" not in response.content

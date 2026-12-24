from __future__ import annotations

from functools import lru_cache
from typing import Any

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field

from agent_data_mcp import __version__
from agent_data_mcp.extensions.amber.auth import (
    AmberAuthError,
    AmberClaims,
    AmberRateLimitError,
    AmberReplayError,
    AmberStateStore,
    AmberTokenVerifier,
)
from agent_data_mcp.config import Settings, get_settings
from agent_data_mcp.extensions.amber.table_access import (
    AmberTableAccessRequest,
    inspect_table_access,
)
from agent_data_mcp.db.declared_tables import declaration_issue
from agent_data_mcp.models.contracts import SqlValidationResult, Status, ValidationIssue
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.tools.service import DataMcpService


class AmberQueryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    sql: str = Field(min_length=1, max_length=65_536)
    datasource: str = "tchouse-c"


class AmberRuntime:
    def __init__(self, settings: Settings, service: DataMcpService | None = None) -> None:
        if not settings.amber_enabled:
            raise AmberAuthError("amber_endpoint_disabled")
        if not settings.amber_jwks_file:
            raise AmberAuthError("amber_jwks_file_required")
        if not settings.amber_state_db:
            raise AmberAuthError("amber_state_db_required")
        if not settings.amber_audit_key_file:
            raise AmberAuthError("amber_audit_key_file_required")
        if not settings.amber_trust_domain or not settings.amber_trust_domain.strip():
            raise AmberAuthError("amber_trust_domain_required")
        if (
            settings.amber_replay_grace_seconds
            < settings.amber_clock_skew_seconds + 60
        ):
            raise AmberAuthError("amber_replay_grace_too_short")
        self.settings = settings
        self.service = service or DataMcpService(build_container(settings))
        self.verifier = AmberTokenVerifier(
            settings.amber_jwks_file,
            issuer=settings.amber_issuer,
            audience=settings.amber_audience,
            clock_skew_seconds=settings.amber_clock_skew_seconds,
            max_lifetime_seconds=settings.amber_max_token_lifetime_seconds,
        )
        access_audience = (settings.amber_access_audience or "").strip()
        if access_audience and access_audience == settings.amber_audience:
            raise AmberAuthError("amber_access_audience_must_differ")
        self.access_verifier = (
            AmberTokenVerifier(
                settings.amber_jwks_file,
                issuer=settings.amber_issuer,
                audience=access_audience,
                clock_skew_seconds=settings.amber_clock_skew_seconds,
                max_lifetime_seconds=settings.amber_max_token_lifetime_seconds,
            )
            if access_audience else None
        )
        self.access_subjects = frozenset(
            subject.strip() for subject in settings.access_audit_allowed_union_ids.split(",")
            if subject.strip()
        )
        self.state = AmberStateStore(
            settings.amber_state_db,
            settings.amber_audit_key_file,
            replay_grace_seconds=settings.amber_replay_grace_seconds,
        )

    def execute(self, authorization: str | None, request: AmberQueryRequest) -> dict[str, Any]:
        claims = self._authenticate(authorization)
        audit_id = self.state.consume_and_record(claims, request.sql, request.datasource)
        audit_context = self._audit_context(claims)
        try:
            self._enforce_channel_policy(claims)
            declaration_kwargs = {}
            if claims.requires is not None:
                issue = declaration_issue(claims.requires)
                if issue is None and request.datasource != "tchouse-c":
                    issue = ValidationIssue(
                        code="undeclared_table", severity="error",
                        message="应用 requires 当前仅支持 ClickHouse 数据源",
                    )
                if issue is not None:
                    result = SqlValidationResult(
                        status=Status.VALIDATION_ERROR, datasource=request.datasource, issues=[issue],
                    ).model_dump()
                    self.state.finish(audit_id, status="validation_error", error_code=issue.code)
                    return {**result, "result_class": "policy_error", "amber_audit_id": audit_id}
                declaration_kwargs["declared_tables"] = claims.requires
            validation = self.service.validate_sql_for_user(
                claims.subject,
                None,
                request.sql,
                request.datasource,
                None,
                None,
                audit_context=audit_context,
                execution_mode="single",
                **declaration_kwargs,
            )
            query_plan_id = validation.get("query_plan_id")
            if not isinstance(query_plan_id, str) or not query_plan_id:
                self.state.finish(
                    audit_id,
                    status=_result_status(validation, "validation_error"),
                    error_code=_result_error_code(validation),
                )
                return {**validation, "amber_audit_id": audit_id}
            result = self.service.run_query_for_user(
                claims.subject,
                None,
                request.sql,
                request.datasource,
                None,
                None,
                audit_context=audit_context,
                query_plan_id=query_plan_id,
                **declaration_kwargs,
            )
            if claims.channel.endswith(".trial"):
                result = {
                    **result,
                    "preview_only": True,
                    "preview_max_rows": self.settings.amber_trial_max_rows,
                    "preview_notice": f"仅预览前 {self.settings.amber_trial_max_rows} 行，不代表全量",
                }
            self.state.finish(
                audit_id,
                status=_result_status(result, "error"),
                error_code=_result_error_code(result),
                row_count=result.get("row_count") if isinstance(result.get("row_count"), int) else None,
            )
            return {**result, "amber_audit_id": audit_id}
        except AmberRateLimitError as exc:
            self.state.finish(audit_id, status="rejected", error_code=str(exc))
            raise
        except Exception:
            self.state.finish(audit_id, status="error", error_code="unhandled_exception")
            raise

    def table_access(
        self, authorization: str | None, request: AmberTableAccessRequest
    ) -> dict[str, Any]:
        if self.access_verifier is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="amber_access_disabled")
        claims = self._authenticate(authorization, self.access_verifier)
        if claims.channel != "schedule" or claims.subject not in self.access_subjects:
            raise AmberAuthError("amber_access_caller_not_allowed")
        audit_id = self.state.record_table_access(claims, request.people, request.tables)
        try:
            self.state.consume_rate_limit(
                claims, max_runs=self.settings.amber_schedule_max_runs_per_minute,
                count_each_call=True,
            )
            people, incomplete = inspect_table_access(self.service.container, claims.subject, request)
        except AmberRateLimitError as exc:
            self.state.finish_table_access(audit_id, status="rejected", error_code=str(exc))
            raise
        except Exception:
            self.state.finish_table_access(audit_id, status="error", error_code="unhandled_exception")
            raise
        self.state.finish_table_access(
            audit_id, status="inconclusive" if incomplete else "success", error_code=incomplete,
        )
        return {
            "status": "success", "scope": "configured_cluster", "amber_audit_id": audit_id,
            "people": people,
        }

    def _authenticate(
        self, authorization: str | None, verifier: AmberTokenVerifier | None = None
    ) -> AmberClaims:
        if not authorization or not authorization.startswith("Amber "):
            raise AmberAuthError("missing_amber_authorization")
        token = authorization[len("Amber ") :].strip()
        if not token:
            raise AmberAuthError("missing_amber_authorization")
        return (verifier or self.verifier).verify(token)

    def _audit_context(self, claims: AmberClaims) -> dict[str, str | None]:
        channel = claims.channel.removesuffix(".trial")
        is_schedule = channel == "schedule"
        return {
            "caller_source": "schedule_creator" if is_schedule else "amber",
            "sender_type": "bot" if is_schedule else "user",
            "session_id": f"amber:{claims.run}",
            "task_id": f"amber:{claims.command}" if is_schedule else None,
            "turn_id": claims.run,
            "captured_at": str(claims.issued_at),
            "trust_domain": self.settings.amber_trust_domain,
            "amber_cmd": claims.command,
            "amber_rev": claims.revision,
            "amber_run": claims.run,
            "amber_channel": claims.channel,
            "amber_jti_ref": claims.jti_ref,
            "amber_call": f"{claims.call_index}/{claims.call_count}",
            "query_max_rows": (
                str(self.settings.amber_trial_max_rows)
                if claims.channel.endswith(".trial")
                else None
            ),
        }

    def _enforce_channel_policy(self, claims: AmberClaims) -> None:
        if claims.channel.removesuffix(".trial") == "schedule":
            self.state.consume_rate_limit(
                claims,
                max_runs=self.settings.amber_schedule_max_runs_per_minute,
            )


def _result_error_code(result: dict[str, Any]) -> str | None:
    direct = result.get("error_code")
    if isinstance(direct, str) and direct:
        return direct
    issues = result.get("issues")
    if isinstance(issues, list):
        for issue in issues:
            if isinstance(issue, dict) and isinstance(issue.get("code"), str):
                return issue["code"]
    return None


def _result_status(result: dict[str, Any], default: str) -> str:
    value = result.get("status", default)
    enum_value = getattr(value, "value", None)
    return enum_value if isinstance(enum_value, str) else str(value)


@lru_cache(maxsize=1)
def get_amber_runtime() -> AmberRuntime:
    return AmberRuntime(get_settings())


amber_app = FastAPI(
    title="agent-data-mcp-amber",
    version=__version__,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)


@amber_app.get("/health")
def amber_health() -> dict[str, Any]:
    settings = get_settings()
    return {
        "status": "ok" if settings.amber_enabled else "disabled",
        "service": "agent-data-mcp-amber",
        "version": __version__,
        "trust_boundary": "pinned_amber_jwks",
    }


@amber_app.post("/amber/query")
def amber_query(
    request: AmberQueryRequest,
    authorization: str | None = Header(default=None, alias="Authorization"),
    runtime: AmberRuntime = Depends(get_amber_runtime),
) -> dict[str, Any]:
    try:
        return runtime.execute(authorization, request)
    except AmberReplayError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except AmberRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)
        ) from exc
    except AmberAuthError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc


@amber_app.post("/amber/table-access")
def amber_table_access(
    request: AmberTableAccessRequest,
    authorization: str | None = Header(default=None, alias="Authorization"),
    runtime: AmberRuntime = Depends(get_amber_runtime),
) -> dict[str, Any]:
    try:
        return runtime.table_access(authorization, request)
    except AmberReplayError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except AmberRateLimitError as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)
        ) from exc
    except AmberAuthError as exc:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc


def main() -> None:
    settings = get_settings()
    if not settings.amber_enabled:
        raise RuntimeError("Amber API disabled: set DATA_MCP_AMBER_ENABLED=true")
    # Validate pinned keys, audit encryption key and replay store before binding a port.
    get_amber_runtime()
    # This process exposes only amber_app. Agent/internal-token endpoints remain on the private
    # Unix socket owned by the main API process and are not reachable from Amber scripts.
    uvicorn.run(amber_app, host="127.0.0.1", port=settings.amber_bind_port, reload=False)


if __name__ == "__main__":
    main()

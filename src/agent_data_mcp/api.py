import hmac
import os
import re
import socket
import stat
from pathlib import Path
from typing import Any, Literal

import uvicorn
from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from agent_data_mcp import __version__
from agent_data_mcp.config import get_settings
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.row_policy_audit import project_row_policy_metadata
from agent_data_mcp.tools.service import DataMcpService

settings = get_settings()
service = DataMcpService(build_container(settings))
app = FastAPI(title=settings.server_name, version=__version__)

INTERNAL_AUTH_HEADER = "X-Internal-Auth"
_SERVING_UNIX_SOCKET = False


class AgentSqlRequestBase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_user_union_id: str
    request_user_open_id: str | None = None
    request_lark_app_id: str | None = None
    caller_source: str | None = None
    caller_sender_type: str | None = None
    caller_session_id: str | None = None
    caller_task_id: str | None = None
    caller_turn_id: str | None = None
    caller_captured_at: str | None = None
    request_user_tchouse_account: str | None = None
    sql: str
    datasource: str = "tchouse-c"

    def audit_context(self) -> dict[str, str | None]:
        return {
            "caller_source": self.caller_source,
            "sender_type": self.caller_sender_type,
            "session_id": self.caller_session_id,
            "task_id": self.caller_task_id,
            "turn_id": self.caller_turn_id,
            "captured_at": self.caller_captured_at,
        }


class AgentSqlValidationRequest(AgentSqlRequestBase):
    all_nodes: StrictBool = False
    repair_chain_id: str | None = None
    execution_mode: Literal["single", "compare"] = "single"


class AgentSqlRequest(AgentSqlRequestBase):
    query_plan_id: str


class AgentRunQueryRequest(AgentSqlRequest):
    all_nodes: StrictBool = False


class AgentExportRequest(AgentSqlRequest):
    filename: str | None = None
    max_export_rows: int | None = Field(default=None, ge=1)
    expected_source_version: str | None = Field(default=None, min_length=1, max_length=256)


class MetadataSnapshotRefreshRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    request_user_union_id: str
    request_user_open_id: str | None = None
    request_lark_app_id: str | None = None
    caller_source: str | None = None
    caller_sender_type: str | None = None
    caller_session_id: str | None = None
    caller_task_id: str | None = None
    caller_turn_id: str | None = None
    caller_captured_at: str | None = None

    def audit_context(self) -> dict[str, str | None]:
        return {
            "caller_source": self.caller_source,
            "sender_type": self.caller_sender_type,
            "session_id": self.caller_session_id,
            "task_id": self.caller_task_id,
            "turn_id": self.caller_turn_id,
            "captured_at": self.caller_captured_at,
        }


class MetadataSnapshotSearchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str
    limit: int = 20
    priority: str | None = None


class DlcTableSearchRequest(MetadataSnapshotRefreshRequest):
    query: str = Field(min_length=1, max_length=500)
    limit: int = Field(default=5, ge=1, le=20)


class SubjectsByTableRequest(MetadataSnapshotRefreshRequest):
    target_tables: list[str]


class ResourcesBySubjectRequest(MetadataSnapshotRefreshRequest):
    target_accounts: list[str] = Field(default_factory=list)
    target_roles: list[str] = Field(default_factory=list)


def require_internal_http_auth(
    request: Request,
    x_internal_auth: str | None = Header(default=None, alias=INTERNAL_AUTH_HEADER),
) -> None:
    """Require a host-only shared secret on every identity-bearing endpoint."""
    expected = (
        settings.internal_auth_token.get_secret_value()
        if settings.internal_auth_token
        else None
    )
    if not expected:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=(
                "Internal identity endpoints disabled: set DATA_MCP_INTERNAL_AUTH_TOKEN "
                "for service-to-service use"
            ),
        )
    if not hmac.compare_digest(x_internal_auth or "", expected):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid internal auth"
        )


@app.get("/health")
def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "service": settings.server_name,
        "version": __version__,
        "env": settings.env,
        "credential_provider": settings.credential_provider,
        "query_executor": settings.query_executor,
        "metadata_provider": settings.metadata_provider,
        "stdio": {
            "standalone_enabled_by_default": False,
            "botmux_proxy_required_for_identity": True,
        },
        "http_identity": {
            "transport": "tcp" if _tcp_bind_enabled() else "unix_socket",
            "socket_path_configured": bool(_socket_path()),
            "enabled": _tcp_bind_enabled() or bool(_socket_path()),
            "auth": "x-internal-auth",
            "dev_insecure_override": False,
            "dev_insecure_override_supported": False,
        },
        "sql_guard": {
            "cte_alias_filter": "enabled",
            "table_function_policy": "numeric_generators_only",
            "show_command_policy": "allow_readonly_show",
        },
        "query_resource_limits": {
            "timeout_seconds": settings.query_timeout_seconds,
            "clickhouse_read_and_memory_limits": "cluster_profile",
            "max_concurrency": settings.query_max_concurrency,
            "queue_wait_seconds": settings.query_queue_wait_seconds,
            "repair_max_failures": settings.query_repair_max_failures,
            "query_plan_single_ttl_seconds": service.query_plans.ttl_seconds,
            "query_plan_compare_ttl_seconds": service.query_plans.compare_ttl_seconds,
        },
        "export_receipt": {
            "schema_version": 1,
            "atomic_sidecar": True,
            "source_version_provider": "unavailable",
            "read_isolation": False,
            "trust_boundary": "tamper_evidence_only",
        },
        "access_audit": {
            "enabled": service.container.access_auditor_factory is not None,
            "execution_identity": "caller_bound",
            "general_query_identity": "caller_bound",
            "caller_allowlist_configured": bool(settings.access_audit_allowed_union_ids.strip()),
            "cluster_configured": bool(settings.access_audit_cluster_nodes.strip()),
            "table_function_policy": "reject",
        },
    }


def _socket_path() -> str:
    return str(settings.http_socket_path)


def _tcp_bind_enabled() -> bool:
    return settings.http_bind_tcp


def _prepare_socket_path(path: str) -> None:
    socket_path = Path(path)
    socket_path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(socket_path.parent, 0o700)
    if not socket_path.exists():
        return
    mode = socket_path.stat().st_mode
    if stat.S_ISSOCK(mode):
        socket_path.unlink()
        return
    raise RuntimeError(f"Refusing to replace non-socket path: {socket_path}")


def _bind_unix_socket(path: str) -> socket.socket:
    _prepare_socket_path(path)
    server_socket = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    previous_umask = os.umask(0o177)
    try:
        server_socket.bind(path)
        os.chmod(path, 0o600)
        server_socket.listen(2048)
    except Exception:
        server_socket.close()
        raise
    finally:
        os.umask(previous_umask)
    return server_socket


@app.post("/agent/validate-sql", dependencies=[Depends(require_internal_http_auth)])
def agent_validate_sql(request: AgentSqlValidationRequest) -> dict[str, Any]:
    return service.validate_sql_for_user(
        request.request_user_union_id,
        request.request_user_open_id,
        request.sql,
        request.datasource,
        request.request_lark_app_id,
        request.request_user_tchouse_account,
        audit_context=request.audit_context(),
        repair_chain_id=request.repair_chain_id,
        execution_mode=request.execution_mode,
        all_nodes=request.all_nodes,
    )


@app.post("/agent/run-query", dependencies=[Depends(require_internal_http_auth)])
def agent_run_query(request: AgentRunQueryRequest) -> dict[str, Any]:
    return service.run_query_for_user(
        request.request_user_union_id,
        request.request_user_open_id,
        request.sql,
        request.datasource,
        request.request_lark_app_id,
        request.request_user_tchouse_account,
        audit_context=request.audit_context(),
        query_plan_id=request.query_plan_id,
        all_nodes=request.all_nodes,
    )


@app.post("/agent/run-ck-permission-metadata", dependencies=[Depends(require_internal_http_auth)])
def agent_run_ck_permission_metadata(request: AgentSqlRequest) -> dict[str, Any]:
    return service.run_query_for_user(
        request.request_user_union_id,
        request.request_user_open_id,
        request.sql,
        request.datasource,
        request.request_lark_app_id,
        request.request_user_tchouse_account,
        audit_context=request.audit_context(),
        query_plan_id=request.query_plan_id,
        permission_metadata_only=True,
    )


@app.post("/agent/export-query-excel-file", dependencies=[Depends(require_internal_http_auth)])
def agent_export_query_excel_file(request: AgentExportRequest) -> dict[str, Any]:
    return service.export_query_to_excel_file(
        request.request_user_union_id,
        request.request_user_open_id,
        request.sql,
        request.datasource,
        request.request_lark_app_id,
        request.request_user_tchouse_account,
        request.filename,
        request.max_export_rows,
        audit_context=request.audit_context(),
        query_plan_id=request.query_plan_id,
        expected_source_version=request.expected_source_version,
    )


@app.post("/agent/refresh-metadata-snapshot", dependencies=[Depends(require_internal_http_auth)])
def agent_refresh_metadata_snapshot(request: MetadataSnapshotRefreshRequest) -> dict[str, Any]:
    return service.refresh_metadata_snapshot_for_owner(
        request.request_user_union_id,
        request.request_user_open_id,
        request.request_lark_app_id,
        audit_context=request.audit_context(),
    )


@app.post("/agent/search-metadata-snapshot", dependencies=[Depends(require_internal_http_auth)])
def agent_search_metadata_snapshot(request: MetadataSnapshotSearchRequest) -> dict[str, Any]:
    return service.search_metadata_snapshot(
        query=request.query,
        limit=request.limit,
        priority=request.priority,
    )


@app.post("/agent/search-dlc-tables", dependencies=[Depends(require_internal_http_auth)])
def agent_search_dlc_tables(request: DlcTableSearchRequest) -> dict[str, Any]:
    return service.search_dlc_tables_for_user(
        request.request_user_union_id,
        request.request_user_open_id,
        request.query,
        request.request_lark_app_id,
        audit_context=request.audit_context(),
        limit=request.limit,
    )


def _audit_http_result(result: dict[str, Any], response: Response) -> dict[str, Any]:
    # The bounded plugin reader can discard an oversized body without losing
    # the opaque audit reference. Never put caller data or arbitrary values here.
    audit_id = result.get("audit_id")
    if isinstance(audit_id, str) and re.fullmatch(r"access_audit_[a-f0-9]{32}", audit_id):
        response.headers["X-Data-MCP-Audit-Id"] = audit_id
    return result


@app.post("/agent/inspect-ck-subjects-by-table", dependencies=[Depends(require_internal_http_auth)])
def agent_inspect_ck_subjects_by_table(
    request: SubjectsByTableRequest, response: Response, include_table_presence: bool = False,
    include_row_policy_status: bool = False,
) -> dict[str, Any]:
    result = service.inspect_ck_subjects_by_table(
        request.request_user_union_id,
        request.request_user_open_id,
        request.request_lark_app_id,
        request.target_tables,
        audit_context=request.audit_context(),
        include_row_policy_status=include_row_policy_status,
    )
    if not include_table_presence:
        result = {key: value for key, value in result.items() if key != "table_presence"}
    return _audit_http_result(result, response)


@app.post("/agent/inspect-ck-row-policies-by-table", dependencies=[Depends(require_internal_http_auth)])
def agent_inspect_ck_row_policies_by_table(request: SubjectsByTableRequest, response: Response) -> dict[str, Any]:
    return _audit_http_result(project_row_policy_metadata(_read_ck_row_policies(request)), response)


@app.post("/agent/deliver-ck-row-policy-details", dependencies=[Depends(require_internal_http_auth)])
def agent_deliver_ck_row_policy_details(request: SubjectsByTableRequest, response: Response) -> dict[str, Any]:
    return _audit_http_result(_read_ck_row_policies(request), response)


def _read_ck_row_policies(request: SubjectsByTableRequest) -> dict[str, Any]:
    return service.inspect_ck_row_policies_by_table(
        request.request_user_union_id,
        request.request_user_open_id,
        request.request_lark_app_id,
        request.target_tables,
        audit_context=request.audit_context(),
    )


@app.post(
    "/agent/inspect-ck-resources-by-subject", dependencies=[Depends(require_internal_http_auth)]
)
def agent_inspect_ck_resources_by_subject(request: ResourcesBySubjectRequest, response: Response) -> dict[str, Any]:
    result = service.inspect_ck_resources_by_subject(
        request.request_user_union_id,
        request.request_user_open_id,
        request.request_lark_app_id,
        request.target_accounts,
        request.target_roles,
        audit_context=request.audit_context(),
    )
    return _audit_http_result(result, response)


@app.post(
    "/agent/audit-ck-default-role-baseline", dependencies=[Depends(require_internal_http_auth)]
)
def agent_audit_ck_default_role_baseline(
    request: MetadataSnapshotRefreshRequest, response: Response,
) -> dict[str, Any]:
    result = service.audit_ck_default_role_baseline(
        request.request_user_union_id,
        request.request_user_open_id,
        request.request_lark_app_id,
        audit_context=request.audit_context(),
    )
    return _audit_http_result(result, response)


def main() -> None:
    global _SERVING_UNIX_SOCKET
    if _tcp_bind_enabled():
        _SERVING_UNIX_SOCKET = False
        uvicorn.run(
            app,
            host="127.0.0.1",
            port=8765,
            reload=False,
        )
        return

    socket_path = _socket_path()
    server_socket = _bind_unix_socket(socket_path)
    _SERVING_UNIX_SOCKET = True
    try:
        uvicorn.run(
            app,
            fd=server_socket.fileno(),
            reload=False,
        )
    finally:
        server_socket.close()


if __name__ == "__main__":
    main()

"""Amber-only, caller-bound lookup of explicit table permission metadata."""

from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from agent_data_mcp.credentials.base import (
    CredentialMappingAmbiguous,
    CredentialMappingUnavailable,
    CredentialResolutionError,
)
from agent_data_mcp.credentials.tchouse_d import TChouseDCredentialResolver
from agent_data_mcp.db.declared_tables import is_qualified_table_name
from agent_data_mcp.dependencies import Container
from agent_data_mcp.models.contracts import UserContext

UnionId = Annotated[str, StringConstraints(pattern=r"^on_[A-Za-z0-9_]+$", max_length=256)]


class AmberTableAccessRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    people: list[UnionId] = Field(min_length=1, max_length=50)
    tables: list[str] = Field(min_length=1, max_length=50)

    @field_validator("tables")
    @classmethod
    def validate_tables(cls, tables: list[str]) -> list[str]:
        if not all(is_qualified_table_name(table) for table in tables):
            raise ValueError("table names must be in database.table format")
        return tables


def inspect_table_access(
    container: Container, caller: str, request: AmberTableAccessRequest
) -> tuple[dict[str, Any], str | None]:
    """Resolve targets internally; only the allowlisted caller connects to ClickHouse."""
    people = list(dict.fromkeys(request.people))
    tables = list(dict.fromkeys(request.tables))
    resolver = container.credentials
    auditor_factory = container.access_auditor_factory
    if (
        not isinstance(resolver, TChouseDCredentialResolver)
        or auditor_factory is None
        or (container.data_sources is not None and container.data_sources.get("tchouse-c") is None)
    ):
        return {person: {"error": "account_lookup_unavailable"} for person in people}, "access_not_configured"
    try:
        caller_credential = resolver.resolve_unique(UserContext(union_id=caller))
        auditor = auditor_factory(caller_credential)
    except (CredentialResolutionError, RuntimeError, ValueError, OSError, TypeError):
        return {person: {"error": "account_lookup_unavailable"} for person in people}, "caller_access_unavailable"

    results: dict[str, Any] = {}
    accounts: dict[str, str] = {}
    for person in people:
        try:
            account = (
                caller_credential.tchouse_account if person == caller
                else resolver.resolve_unique_account(UserContext(union_id=person))
            )
            if not account or len(account) > 128 or not account.isprintable():
                raise ValueError("invalid_account_mapping")
            accounts[person] = account
        except CredentialMappingUnavailable:
            results[person] = {"error": "no_account"}
        except CredentialMappingAmbiguous:
            results[person] = {"error": "ambiguous_account"}
        except (CredentialResolutionError, RuntimeError, ValueError, OSError, TypeError):
            results[person] = {"error": "account_lookup_unavailable"}

    try:
        matrix = auditor.table_access(accounts=list(accounts.values()), tables=tables) if accounts else {}
    except Exception:  # Metadata/connection errors are inconclusive; never echo backend details.
        matrix = {}
    unknown = {table: {"access": "unknown", "missing": []} for table in tables}
    for person, account in accounts.items():
        results[person] = {"account": account, "tables": matrix.get(account, unknown)}
    incomplete = any(
        item.get("error") == "account_lookup_unavailable"
        or any(table["access"] == "unknown" for table in item.get("tables", {}).values())
        for item in results.values()
    )
    return results, "table_access_incomplete" if incomplete else None

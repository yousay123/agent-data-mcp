"""Synthetic mapping service for Python and real MCP/HTTP integration tests."""
import json
import socket
import sqlite3
import sys
from pathlib import Path

from agent_data_mcp.config import Settings
from agent_data_mcp.credentials.memory import MemoryCredentialResolver
from agent_data_mcp.db.query_executor import QueryExecutor
from agent_data_mcp.db.sql_guard import SqlGuard
from agent_data_mcp.dependencies import Container
from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog
from agent_data_mcp.models.contracts import ColumnMeta, QueryResult, Status, TableMeta
from agent_data_mcp.tools.service import DataMcpService

TABLE = "sample_directory.sample_links"
LOOKUP_SQL = f"SELECT lookup_key, mapped_label FROM {TABLE} WHERE lookup_key IN ('sample_key_0', 'sample_key_1')"
CONFIG = {"tables": [
    {"table": TABLE, "key_column": "lookup_key", "return_columns": ["lookup_key", "mapped_label"],
     "max_keys": 2, "latest_partition": True, "partition_column": "snapshot_slot"},
    {"table": "sample_directory.sample_static", "key_column": "lookup_key",
     "return_columns": ["mapped_label"], "latest_partition": False},
]}
# Independently generated values and partition ordinals, no source records.
RECORDS = [(f"sample_key_{index}", f"sample_label_{index}_{slot}", slot, "SYNTHETIC_UNAPPROVED")
           for index in range(3) for slot in range(1, 3) if not (index == 1 and slot == 2)]
ACTOR = "on_sample_actor"
AUTH = "synthetic_mapping_test_token"


def write_config(path: Path, config=CONFIG) -> Path:
    path.write_text(json.dumps(config), encoding="utf-8")
    path.chmod(0o600)
    return path


class SyntheticExecutor(QueryExecutor):
    def __init__(self):
        self.calls = []

    def run(self, credential, sql, timeout_seconds, max_rows=None):
        assert credential.user_union_id == ACTOR and credential.tchouse_account == "sample_reader"
        self.calls.append((credential.user_union_id, credential.tchouse_account, sql))
        with sqlite3.connect(":memory:") as db:
            db.execute("ATTACH DATABASE ':memory:' AS sample_directory")
            db.execute("CREATE TABLE sample_directory.sample_links (lookup_key TEXT, mapped_label TEXT, snapshot_slot INTEGER, extra_value TEXT)")
            db.executemany("INSERT INTO sample_directory.sample_links VALUES (?, ?, ?, ?)", RECORDS)
            db.execute("CREATE TABLE sample_directory.sample_static (lookup_key TEXT, mapped_label TEXT)")
            db.executemany("INSERT INTO sample_directory.sample_static VALUES (?, ?)", [row[:2] for row in RECORDS])
            cursor = db.execute(sql)
            names = [column[0] for column in cursor.description]
            rows = [dict(zip(names, values)) for values in cursor.fetchall()]
        return QueryResult(status=Status.SUCCESS, query_id="synthetic_query", sql=sql,
                           columns=[ColumnMeta(name=name, type="String") for name in names], rows=rows, row_count=len(rows))


def build_service(root: Path, with_config: bool = True):
    config_path = root / "mapping.json"
    if with_config:
        write_config(config_path)
    credential_file = root / "credentials.json"
    credential_file.write_text(json.dumps({"credentials": [{
        "user_union_id": ACTOR, "tchouse_account": "sample_reader",
        "jdbc_url": "jdbc:clickhouse://example.invalid:8123/sample_directory",
        "password_secret_ref": "synthetic_ref",
    }]}))
    settings = Settings(
        METADATA_PROVIDER="memory", CREDENTIAL_PROVIDER="memory", QUERY_EXECUTOR="dry_run",
        CREDENTIAL_MEMORY_FILE=credential_file, DATA_MCP_PERMISSION_MAPPING_FILE=config_path if with_config else None,
        DATA_MCP_INTERNAL_AUTH_TOKEN=AUTH,
    )
    # Production query-level access probes supply minimal table metadata. The
    # synthetic catalog shares that shape; partition selection is checked by
    # actually executing the generated SELECT against the synthetic records.
    columns = [ColumnMeta(name=name, type="String") for name in ("lookup_key", "mapped_label", "snapshot_slot", "extra_value")]
    catalog = MemoryMetadataCatalog([TableMeta(database="sample_directory", table=table, columns=columns)
                                     for table in ("sample_links", "sample_static")])
    executor = SyntheticExecutor()
    service = DataMcpService(Container(settings=settings, credentials=MemoryCredentialResolver(credential_file),
        catalog=catalog, sql_guard=SqlGuard(settings=settings, catalog=catalog), executor=executor))
    return service, executor


def main():
    import uvicorn
    from agent_data_mcp import api

    root = Path(sys.argv[1])
    service, _ = build_service(root)
    api.service = service
    api.settings = service.container.settings
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        (root / "api-port").write_text(str(sock.getsockname()[1]))
        server = uvicorn.Server(uvicorn.Config(api.app, log_level="error", access_log=False))
        server.run(sockets=[sock])


if __name__ == "__main__":
    main()

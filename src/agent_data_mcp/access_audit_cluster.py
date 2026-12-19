"""Caller-bound, fixed-template inspection of an explicitly configured cluster."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, replace
from typing import Any, Callable
from urllib.parse import urlsplit

from agent_data_mcp.db.query_executor import ClickHouseJdbcTarget


_IDENTIFIER = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_NODE_LIMIT = 64
_NODE_POSITION_LIMIT = 999
Query = Callable[[ClickHouseJdbcTarget, str], list[dict[str, Any]]]


def _unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate cluster configuration field")
        result[key] = value
    return result


def _positive_position(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        raise ValueError("invalid node position")
    if isinstance(value, str) and not re.fullmatch(r"[1-9][0-9]*", value):
        raise ValueError("invalid node position")
    position = int(value)
    if not 1 <= position <= _NODE_POSITION_LIMIT:
        raise ValueError("invalid node position")
    return position


def _endpoint(value: Any, *, require_https: bool) -> str:
    if not isinstance(value, str) or any(char.isspace() for char in value):
        raise ValueError("invalid node endpoint")
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or (require_https and parsed.scheme != "https")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("invalid node endpoint")
    port = parsed.port if parsed.port is not None else (8443 if parsed.scheme == "https" else 8123)
    hostname = parsed.hostname
    if not 1 <= port <= 65535 or not re.fullmatch(r"[A-Za-z0-9_.:-]+", hostname):
        raise ValueError("invalid node endpoint")
    authority = f"[{hostname}]" if ":" in hostname else hostname
    return f"{parsed.scheme}://{authority}:{port}/"


@dataclass(frozen=True)
class AuditNode:
    shard: int
    replica: int
    hostname: str
    target: ClickHouseJdbcTarget

    @property
    def node_id(self) -> str:
        return f"node_{self.shard}_{self.replica}"


@dataclass(frozen=True)
class AuditCluster:
    name: str
    nodes: dict[str, AuditNode]
    entry: ClickHouseJdbcTarget
    max_rows: int

    @classmethod
    def from_config(cls, raw: str, entry: ClickHouseJdbcTarget, max_rows: int) -> AuditCluster:
        try:
            config = json.loads(raw, object_pairs_hook=_unique_object)
            if not isinstance(config, dict) or set(config) != {"cluster", "nodes"}:
                raise ValueError("invalid cluster configuration")
            name, items = config["cluster"], config["nodes"]
            if not isinstance(name, str) or not _IDENTIFIER.fullmatch(name):
                raise ValueError("invalid cluster name")
            if not isinstance(items, list) or not 1 <= len(items) <= _NODE_LIMIT:
                raise ValueError("invalid node count")
            nodes: dict[str, AuditNode] = {}
            hostnames: set[str] = set()
            endpoints: set[str] = set()
            for item in items:
                if not isinstance(item, dict) or set(item) != {"shard", "replica", "hostname", "endpoint"}:
                    raise ValueError("invalid cluster node")
                hostname = item["hostname"]
                if not isinstance(hostname, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,255}", hostname):
                    raise ValueError("invalid node hostname")
                endpoint = _endpoint(item["endpoint"], require_https=entry.endpoint.startswith("https://"))
                node = AuditNode(
                    _positive_position(item["shard"]), _positive_position(item["replica"]),
                    hostname, replace(entry, endpoint=endpoint),
                )
                if node.node_id in nodes or hostname in hostnames or endpoint in endpoints:
                    raise ValueError("duplicate cluster node")
                nodes[node.node_id] = node
                hostnames.add(hostname)
                endpoints.add(endpoint)
            return cls(name, dict(sorted(nodes.items())), entry, max_rows)
        except (TypeError, ValueError) as exc:
            raise RuntimeError("invalid_cluster_config") from exc

    def topology(self, query: Query, node: AuditNode | None = None) -> dict[str, tuple[str, int]]:
        target = node.target if node else self.entry
        rows = query(
            target,
            "SELECT hostName() AS audit_host, currentUser() AS audit_user, "
            "shard_num, replica_num, host_name, port, is_local FROM system.clusters "
            f"WHERE cluster = '{self.name}' ORDER BY shard_num, replica_num",
        )
        topology: dict[str, tuple[str, int]] = {}
        local: list[str] = []
        actual_hosts: set[str] = set()
        try:
            for row in rows:
                if row.get("audit_user") != target.user:
                    raise RuntimeError("cluster_identity_mismatch")
                actual_host = row.get("audit_host")
                if not isinstance(actual_host, str) or not actual_host:
                    raise ValueError("missing host identity")
                actual_hosts.add(actual_host)
                node_id = f"node_{_positive_position(row['shard_num'])}_{_positive_position(row['replica_num'])}"
                host, port = row["host_name"], int(row["port"])
                if not isinstance(host, str) or not host or not 1 <= port <= 65535 or node_id in topology:
                    raise ValueError("invalid cluster topology")
                topology[node_id] = (host, port)
                if row.get("is_local") not in (0, 1, "0", "1"):
                    raise ValueError("invalid local indicator")
                if int(row["is_local"]) == 1:
                    local.append(node_id)
            if set(topology) != set(self.nodes) or len(set(topology.values())) != len(topology):
                raise RuntimeError("cluster_topology_mismatch")
            if len(local) != 1 or actual_hosts != {self.nodes[local[0]].hostname}:
                raise RuntimeError("cluster_node_mismatch")
            if node and local != [node.node_id]:
                raise RuntimeError("cluster_node_mismatch")
        except (KeyError, TypeError, ValueError) as exc:
            raise RuntimeError("cluster_topology_invalid") from exc
        return topology

    def assert_topology(self, query: Query, expected: dict[str, tuple[str, int]], node: AuditNode | None = None) -> None:
        if self.topology(query, node) != expected:
            raise RuntimeError("cluster_topology_mismatch")

    def query_rows(self, query: Query, node: AuditNode, sql: str, columns: tuple[str, ...]) -> list[dict[str, Any]]:
        # An aggregate produces a caller/host proof even for an empty metadata
        # result. The inner limit keeps the collection bounded, and an extra row
        # distinguishes a complete response from overflow. No remote functions or
        # caller-supplied SQL are used.
        limit = self.max_rows + 1
        fields = ", ".join(columns)
        rows = query(
            node.target,
            "SELECT hostName() AS audit_host, currentUser() AS audit_user, "
            f"count() AS audit_count, groupArray({limit})(tuple({fields})) AS audit_rows "
            f"FROM ({sql} LIMIT {limit})",
        )
        if len(rows) != 1:
            raise RuntimeError("cluster_metadata_response_invalid")
        envelope = rows[0]
        if envelope.get("audit_host") != node.hostname or envelope.get("audit_user") != node.target.user:
            raise RuntimeError("cluster_identity_mismatch")
        count = envelope.get("audit_count")
        payload = envelope.get("audit_rows")
        if isinstance(count, bool) or not isinstance(count, (int, str)) or not str(count).isdigit():
            raise RuntimeError("cluster_metadata_response_invalid")
        if int(count) > self.max_rows:
            raise RuntimeError("cluster_metadata_result_limit_exceeded")
        if not isinstance(payload, list) or len(payload) != int(count):
            raise RuntimeError("cluster_metadata_response_invalid")
        result = []
        for row in payload:
            if isinstance(row, list) and len(row) == len(columns):
                result.append(dict(zip(columns, row, strict=True)))
            elif isinstance(row, dict) and set(row) == set(columns):
                result.append(row)
            else:
                raise RuntimeError("cluster_metadata_response_invalid")
        return result

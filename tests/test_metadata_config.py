import json

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.datasources.dlc import DlcMetadataCatalog
from agent_data_mcp.dependencies import build_container
from agent_data_mcp.metadata.catalog import MemoryMetadataCatalog


def test_memory_catalog_uses_explicit_definition_file(tmp_path):
    path = tmp_path / "tables.json"
    path.write_text(json.dumps([{"database": "demo", "table": "sample", "partition_fields": ["date_key"]}]))
    settings = Settings(METADATA_PROVIDER="memory", DATA_MCP_MEMORY_METADATA_FILE=path)
    catalog = build_container(settings).catalog
    assert catalog.describe_table("demo.sample").partition_fields == ["date_key"]
    assert catalog.describe_table("demo.events_daily") is None
    path.write_text("[]")
    assert not build_container(settings).catalog.suggest_tables("")
    assert not MemoryMetadataCatalog([]).suggest_tables("")


def test_optional_dlc_alias_configuration_does_not_bundle_domain_aliases(tmp_path):
    assert DlcMetadataCatalog(Settings(), object()).search_aliases == {}
    path = tmp_path / "aliases.json"
    path.write_text(json.dumps({"Sample Label": "SAMPLE_NAME"}))
    settings = Settings(DATA_MCP_DLC_TABLE_SEARCH_ALIASES_FILE=path)
    assert DlcMetadataCatalog(settings, object()).search_aliases == {"sample label": "sample_name"}
    path.write_text('{"label": ["invalid"]}')
    with pytest.raises(ValueError, match="aliases must map"):
        DlcMetadataCatalog(settings, object())

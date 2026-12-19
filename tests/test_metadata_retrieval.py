"""Signed snapshots with independently constructed text and a fixed synthetic clock."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
import hashlib
import json

import pytest

from agent_data_mcp.metadata import snapshot as module
from agent_data_mcp.metadata.snapshot import CATALOG_NAME, MANIFEST_NAME, RAW_NAME, SnapshotError
from tests.test_metadata_snapshot import _settings, _example_row, _install_source, _refresh, _current


@pytest.fixture
def local_snapshot(tmp_path, monkeypatch):
    instant = datetime(2040, 4, 5, tzinfo=UTC)
    clock = [instant]

    class ClockDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0].astimezone(tz)

    monkeypatch.setattr(module, "datetime", ClockDateTime)
    monkeypatch.setattr(module, "time", SimpleNamespace(time=lambda: clock[0].timestamp()))
    settings = _settings(tmp_path, DATA_MCP_METADATA_SNAPSHOT_MAX_AGE_SECONDS=60)

    def install(rows):
        _install_source(monkeypatch, [{**row, "ds": instant.strftime("%Y%m%d")} for row in rows])
        _refresh(settings)
        # Search must use only the published local snapshot.
        def no_database(**kwargs):
            pytest.fail("search attempted a database connection")
        monkeypatch.setattr(module, "execute_clickhouse_json", no_database)
        return settings

    return install, clock


def test_chinese_sentence_and_punctuation_recall_with_match_labels(local_snapshot):
    install, _ = local_snapshot
    settings = install([_example_row(table="dws_lighthouse_df", column="stock", column_comment="灯塔库存"),
                        _example_row(table="dws_glider_df", column="speed", column_comment="滑翔速度")])
    sentence = module.search_metadata_snapshot(settings, query="请查询灯塔库存，便于安排。")
    assert sentence["status"] == "success"
    assert [row["table_name"] for row in sentence["results"]] == ["dws_lighthouse_df"]
    assert sentence["results"][0]["match_type"] == "部分命中"
    exact = module.search_metadata_snapshot(settings, query="灯塔库存")
    assert exact["results"][0]["match_type"] == "完全命中"
    punctuated = module.search_metadata_snapshot(settings, query="灯塔，库存；STOCK!")
    assert punctuated["results"][0]["match_type"] == "完全命中"
    assert module.search_metadata_snapshot(settings, query="紫晶飞船")["status"] == "not_found"
    assert exact["selection_status"] == "candidates_only"
    assert exact["snapshot"]["stale"] is False


def test_chinese_bigrams_overlap_without_dictionary(local_snapshot):
    install, _ = local_snapshot
    settings = install([_example_row(column_comment="河灯")])
    found = module.search_metadata_snapshot(settings, query="星河灯")
    assert found["status"] == "success"
    assert found["results"][0]["match_type"] == "部分命中"


def test_rare_fragment_outranks_frequent_fragment_across_entire_snapshot(local_snapshot):
    install, _ = local_snapshot
    # The common fragment appears in seven rows; the rare one in one row.
    rows = [_example_row(table=f"dws_common_{i}", column="metric", column_comment="普通")
            for i in range(7)]
    rows += [_example_row(table="dws_rare", column="metric", column_comment="稀有")]
    settings = install(rows)
    found = module.search_metadata_snapshot(settings, query="普通 稀有", limit=10)
    assert found["results"][0]["table_name"] == "dws_rare"
    assert found["results"][0]["match_score"] > found["results"][1]["match_score"]
    assert all(row["match_type"] == "部分命中" for row in found["results"])
    repeated = module.search_metadata_snapshot(settings, query="普通、稀有、普通、普通", limit=10)
    assert repeated["results"] == found["results"]


def test_frequency_is_measured_before_priority_filter(local_snapshot):
    install, _ = local_snapshot
    rows = [_example_row(table="dws_a", column_comment="普通"),
            _example_row(table="dws_z", column_comment="稀有")]
    rows += [_example_row(table=f"dws_background_{i}", priority="2", column_comment="普通")
             for i in range(5)]
    settings = install(rows)
    found = module.search_metadata_snapshot(settings, query="普通 稀有", priority="1")
    assert [row["table_name"] for row in found["results"]] == ["dws_z", "dws_a"]


def test_english_identifier_words_outweigh_chinese_and_do_not_match_inside_words(local_snapshot):
    install, _ = local_snapshot
    settings = install([_example_row(table="dws_a", column="amountish", column_comment="灯塔"),
                        _example_row(table="dws_z", column="synthetic_amount", column_comment="其它")])
    found = module.search_metadata_snapshot(settings, query="灯塔，amount")
    assert [row["table_name"] for row in found["results"]] == ["dws_z", "dws_a"]
    assert found["results"][0]["match_score"] > found["results"][1]["match_score"]
    word = module.search_metadata_snapshot(settings, query="amount")
    assert [row["table_name"] for row in word["results"]] == ["dws_z"]
    assert word["results"][0]["match_type"] == "完全命中"
    named = module.search_metadata_snapshot(settings, query="`example_database`.`dws_z`")
    assert named["results"][0]["table_name"] == "dws_z"
    assert named["results"][0]["match_type"] == "完全命中"


@pytest.mark.parametrize("field", ["table_name", "column_name", "table_comment", "column_comment", "biz_definition", "biz_domain", "full_path"])
def test_fragments_search_each_metadata_field(local_snapshot, field):
    install, _ = local_snapshot
    settings = install([_example_row(**{field: "星河灯塔"})])
    found = module.search_metadata_snapshot(settings, query="星河灯塔")
    assert found["results"][0]["match_type"] == "完全命中"


@pytest.mark.parametrize("advance", [timedelta(seconds=61), timedelta(days=3)])
def test_old_signed_snapshot_returns_candidates_and_generation_time(local_snapshot, tmp_path, advance):
    install, clock = local_snapshot
    settings = install([_example_row()])
    original_time = int(clock[0].timestamp())
    clock[0] += advance
    if advance.days:
        # Isolate an old partition from snapshot age: the manifest is fresh.
        original_time = int(clock[0].timestamp())
        _resign(settings, _current(tmp_path), lambda m: m.update(generated_at=original_time))
    found = module.search_metadata_snapshot(settings, query="example")
    assert found["status"] == "success"
    assert found["snapshot"]["stale"] is True
    assert found["snapshot"]["generated_at"] == original_time
    missing = module.search_metadata_snapshot(settings, query="purpleglider")
    assert missing["status"] == "not_found" and missing["snapshot"]["stale"] is True


def _resign(settings, directory, edit):
    path = directory / MANIFEST_NAME
    manifest = json.loads(path.read_text())
    edit(manifest)
    key = module._load_or_create_signing_key(module._paths(settings))
    manifest["signature"] = module._sign_manifest(manifest, key)
    path.write_text(json.dumps(manifest))


@pytest.mark.parametrize("damage,code", [
    ("catalog_hash", "metadata_snapshot_hash_mismatch"),
    ("raw_hash", "metadata_snapshot_hash_mismatch"),
    ("signature", "metadata_snapshot_signature_invalid"),
    ("schema", "metadata_snapshot_schema_mismatch"),
    ("manifest", "metadata_snapshot_manifest_invalid"),
    ("catalog_schema", "metadata_snapshot_catalog_invalid"),
    ("partition_format", "metadata_snapshot_partition_invalid"),
])
def test_old_snapshot_still_rejects_integrity_and_schema_errors(local_snapshot, tmp_path, damage, code):
    install, clock = local_snapshot
    settings = install([_example_row()])
    directory = _current(tmp_path)
    clock[0] += timedelta(days=3)
    if damage in {"catalog_hash", "raw_hash"}:
        path = directory / (CATALOG_NAME if damage == "catalog_hash" else RAW_NAME)
        path.write_bytes(path.read_bytes() + b"\n")
    elif damage == "signature":
        manifest_path = directory / MANIFEST_NAME
        manifest = json.loads(manifest_path.read_text())
        manifest["row_count"] += 1
        manifest_path.write_text(json.dumps(manifest))
    elif damage == "schema":
        _resign(settings, directory, lambda m: m.update(whitelist_fields=[]))
    elif damage == "manifest":
        _resign(settings, directory, lambda m: m.update(catalog_file="other.jsonl"))
    elif damage == "catalog_schema":
        path = directory / CATALOG_NAME
        row = json.loads(path.read_text())
        row["unexpected"] = "synthetic"
        path.write_text(json.dumps(row) + "\n")
        _resign(settings, directory, lambda m: m.update(catalog_sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
    else:
        path = directory / CATALOG_NAME
        row = json.loads(path.read_text())
        row["ds"] = "bad_partition"
        path.write_text(json.dumps(row) + "\n")
        _resign(settings, directory, lambda m: m.update(partition="bad_partition", catalog_sha256=hashlib.sha256(path.read_bytes()).hexdigest()))
    with pytest.raises(SnapshotError) as error:
        module.search_metadata_snapshot(settings, query="example")
    assert error.value.code == code


def test_future_partition_and_future_generation_still_fail(local_snapshot, tmp_path):
    install, clock = local_snapshot
    settings = install([_example_row()])
    clock[0] -= timedelta(days=3)
    with pytest.raises(SnapshotError) as error:
        module.search_metadata_snapshot(settings, query="example")
    assert error.value.code == "metadata_snapshot_timestamp_invalid"
    # A valid old generation timestamp cannot make a future partition acceptable.
    _resign(settings, _current(tmp_path), lambda m: m.update(generated_at=int(clock[0].timestamp())))
    with pytest.raises(SnapshotError) as error:
        module.search_metadata_snapshot(settings, query="example")
    assert error.value.code == "metadata_snapshot_partition_stale"


def test_expired_generation_with_current_partition_is_searchable(local_snapshot, tmp_path):
    install, clock = local_snapshot
    settings = install([_example_row()])
    directory = _current(tmp_path)
    expired_at = int(clock[0].timestamp()) - settings.metadata_snapshot_max_age_seconds - 1
    _resign(settings, directory, lambda m: m.update(generated_at=expired_at))
    manifest = json.loads((directory / MANIFEST_NAME).read_text())
    assert manifest["partition"] == clock[0].strftime("%Y%m%d")
    found = module.search_metadata_snapshot(settings, query="example")
    assert found["status"] == "success" and found["results"]
    assert found["snapshot"]["stale"] is True
    assert found["snapshot"]["generated_at"] == expired_at


def test_future_partition_with_current_generation_is_rejected(local_snapshot, tmp_path):
    install, clock = local_snapshot
    settings = install([_example_row()])
    directory = _current(tmp_path)
    future_partition = (clock[0] + timedelta(days=1)).strftime("%Y%m%d")
    # Build a fully consistent, correctly signed future-partition fixture.
    # Timestamp, hashes and catalog/manifest partition binding all remain valid.
    for filename in (CATALOG_NAME, RAW_NAME):
        path = directory / filename
        row = json.loads(path.read_text())
        row["ds"] = future_partition
        path.write_text(json.dumps(row) + "\n")
    _resign(settings, directory, lambda m: m.update(
        partition=future_partition,
        catalog_sha256=hashlib.sha256((directory / CATALOG_NAME).read_bytes()).hexdigest(),
        raw_sha256=hashlib.sha256((directory / RAW_NAME).read_bytes()).hexdigest(),
    ))
    manifest = json.loads((directory / MANIFEST_NAME).read_text())
    assert manifest["generated_at"] == int(clock[0].timestamp())
    with pytest.raises(SnapshotError) as error:
        module.search_metadata_snapshot(settings, query="example")
    assert error.value.code == "metadata_snapshot_partition_stale"

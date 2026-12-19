"""Independently constructed SQL/error templates, never query or result samples."""
import json
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError

import pytest

from agent_data_mcp.config import Settings
from agent_data_mcp.db import sql_guard as module
from agent_data_mcp.db.sql_guard import SqlGuard
from agent_data_mcp.metadata.catalog import TChouseCMetadataCatalog
from agent_data_mcp.models.contracts import SqlValidationResult, Status, ValidationIssue
from tests.test_sql_guard import _user, _credential

CASES = json.loads((Path(__file__).parent / 'fixtures/sql-error-identifiers.json').read_text())


def _validate(monkeypatch, case):
    def error(**kwargs):
        body = f"Code: 47. DB::Exception: {case['message']}. ({case['error_name']}) (version 99.1)".encode()
        raise HTTPError('https://synthetic.invalid', 500, 'synthetic', {}, BytesIO(body))
    monkeypatch.setattr(module, 'execute_clickhouse_json', error)
    settings = Settings(METADATA_PROVIDER='tchouse_c', REQUIRE_PARTITION_FILTER=False)
    return SqlGuard(settings, TChouseCMetadataCatalog(settings)).validate(_user(), case['sql'], credential=_credential())


@pytest.mark.parametrize('case', CASES, ids=lambda case: case['name'])
def test_probe_diagnostics_include_only_submitted_identifiers(monkeypatch, case):
    result = _validate(monkeypatch, case)
    assert result.status == Status.VALIDATION_ERROR
    issue = result.issues[0]
    assert issue.ck_error_name == case['error_name']
    assert issue.sql_identifiers == case['expected']
    wire = result.model_dump()['issues'][0]
    if case['expected'] is None:
        assert 'sql_identifiers' not in wire
    else:
        assert wire['sql_identifiers'] == case['expected']
    assert '_probe_audit' not in wire


def test_name_length_and_component_format(monkeypatch):
    for name, expected in [('x' * 128, ['x' * 128]), ('x' * 129, None), ('synthetic..field', None), ('_valid_name', ['_valid_name'])]:
        result = _validate(monkeypatch, {'message': f'Unknown identifier: `{name}`',
            'error_name': 'UNKNOWN_IDENTIFIER', 'sql': f'SELECT `{name}` FROM synthetic.events'})
        assert result.issues[0].sql_identifiers == expected


def test_incomplete_body_cannot_supply_identifiers(monkeypatch):
    def error(**kwargs):
        body = b'Unknown identifier synthetic_key (UNKNOWN_IDENTIFIER) (version 99.1)'
        raise HTTPError('https://synthetic.invalid', 500, 'synthetic', {'Content-Length': str(len(body) + 1)}, BytesIO(body))
    monkeypatch.setattr(module, 'execute_clickhouse_json', error)
    settings = Settings(METADATA_PROVIDER='tchouse_c', REQUIRE_PARTITION_FILTER=False)
    result = SqlGuard(settings, TChouseCMetadataCatalog(settings)).validate(_user(), 'SELECT synthetic_key FROM synthetic.events', credential=_credential())
    assert result.issues[0].sql_identifiers is None


def test_nested_serialization_omits_absent_field_and_preserves_private_attrs():
    issue = ValidationIssue(code='sql_error', severity='error', message='fixed')
    issue._probe_audit = {'response_body': 'SYNTHETIC_PRIVATE'}
    result = SqlValidationResult(status=Status.VALIDATION_ERROR, issues=[issue])
    assert 'sql_identifiers' not in result.model_dump()['issues'][0]
    assert 'SYNTHETIC_PRIVATE' not in result.model_dump_json()

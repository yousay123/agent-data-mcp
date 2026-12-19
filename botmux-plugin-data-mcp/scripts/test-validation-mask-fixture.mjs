// Exercise the data service's actual sanitizer with independently synthetic inputs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export function serviceMaskedMessages(cases) {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const result = spawnSync(process.env.DATA_MCP_TEST_PYTHON || 'python3', ['-c',
    'import json,sys; from agent_data_mcp.db.validation_message import mask_validation_message; print(json.dumps([mask_validation_message(c["error"], c["sql"]) for c in json.load(sys.stdin)]))'],
  { cwd: repo, env: { ...process.env, PYTHONPATH: join(repo, 'src') }, input: JSON.stringify(cases), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

export function serviceIdentifierIssues(cases) {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const code = `import json,sys
from io import BytesIO
from urllib.error import HTTPError
from agent_data_mcp.db.sql_guard import _read_probe_http_error
result=[]
for c in json.load(sys.stdin):
 body=("Code: 47. DB::Exception: "+c["message"]+". ("+c["error_name"]+") (version 99.1)").encode()
 issue=_read_probe_http_error(HTTPError("https://synthetic.invalid",500,"synthetic",{},BytesIO(body)), "", "metadata_probe_query_"+"ab"*16, c["sql"])
 result.append(issue.model_dump())
print(json.dumps(result))`;
  const result = spawnSync(process.env.DATA_MCP_TEST_PYTHON || 'python3', ['-c', code],
    { cwd: repo, env: { ...process.env, PYTHONPATH: join(repo, 'src') }, input: JSON.stringify(cases), encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

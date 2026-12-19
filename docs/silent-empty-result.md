# Empty-result explanations for conditional reminders

Express the condition in SQL, validate that exact SQL, and always execute the
query under the existing trusted running identity. The advertised tool schema
requires a nonblank `empty_result_reason` for every call (`minLength` and
non-whitespace `pattern` are declared). Supply the planned condition and
scope; for an unconditional query use `查询条件未匹配到记录`. Scheduled task
prompts must explicitly include `为空时原因：…`, and must not promise SQL or
extra sections for an empty result.
It must not contain query observations, data rows or inferred result values.

A successful zero-row response with an actual empty rows/data array sends one
fixed notice: `本轮已查询，结果为空；原因：<条件说明>`.
The explanation comes only from that pre-execution argument, with whitespace
normalized, text formatting escaped and a 500-character bound. Missing or blank
text uses `查询条件未匹配到记录`. Runtime behavior remains permissive: a
missing/blank reason still executes and consumes the plan under the existing
rules. No parameter refusal or automatic correction path is introduced. A scalar zero
in one returned row is not an empty result. SQL/permission/transport failures
continue through the existing failure-card path, distinct from empty success.

No result Agent is invoked to invent or summarize an empty result. Nonempty
responses retain their existing analysis and protected artifact delivery.
The private audit event `empty_result_notice_requested` records successful
empty execution and zero-row metadata, not SQL or result rows. It is not proof
of delivery; the ordinary host receipt/store remains authoritative. Existing
metadata anchors and read-only expiry/version checks protect newer generations.

Empty notices use only the ordinary protected delivery envelope. The existing
host sends it through its normal route and returns the usual `{status: submitted}`
receipt, without query values or the condition explanation. A submission receipt
is not proof of delivery; the existing host status/ledger remains authoritative.
No host changes, special markers, empty-notice receipt, no-delivery parameter or
suppressed-send protocol are needed. Do not resend a submitted explanation.

The change adds no metric, threshold, identity source, configuration or query
rejection rule. Tests use independent SQLite inputs, and real test-environment
acceptance must cover matching conditions, empty explanations and query failure.

## Reproducing the unchanged-host integration

With a dependency-ready host checkout that already supports scheduled protected
delivery, run the built plugin's delivery suite under the host's fenced Bun
runner. Set `DATA_MCP_TEST_BOTMUX_ROOT` to that unchanged checkout and run
`bun scripts/test-result-delivery.mjs` from the plugin directory. The optional
integration loads its real gateway, SDK transports, turn lifetime, protected
store and delivery implementation. The plugin server is a real stdio process;
SQLite and the model/provider endpoints are controlled synthetic fixtures.

It covers empty explanation, matched analysis and query failure: one SQL
execution and one protected send each, only submitted visible outside, and a
durable final delivery record. It bypasses plugin installation discovery only.
This is component integration, not live Feishu or live inference acceptance.

## Claude Code client acceptance

The optional `scripts/test-claude-required-reason.mjs` uses an installed Claude
Code client, the unchanged host's protected gateway and the actual plugin stdio
server. Only the model/query HTTP endpoints and Feishu send are synthetic. Run
it under the host's fenced Bun runner with `DATA_MCP_TEST_BOTMUX_ROOT` set to the
unchanged host checkout; `DATA_MCP_TEST_CLAUDE_BIN` optionally selects the CLI.
The model fixture first omits the required reason, then submits a reason. It
checks the actual advertised schema, the next provider request's tool result,
query execution and protected delivery, and reports whether the client blocked
the malformed call. It does not measure real-model compliance.

Observed locally on macOS with Claude Code 2.1.296: the required field was advertised,
but the client forwarded the missing argument. The query ran once and sent the
default empty explanation; the subsequent call with a reason also ran once and
sent that reason. Thus this version does not provide client-side correction for
this missing field. This local experiment is not TEST deployment acceptance. The TEST host and
other client versions must be measured separately. Schema
required is guidance; runtime stays permissive, with no automatic-correction
guarantee and no new host error channel.

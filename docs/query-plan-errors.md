# Query-plan error cards

The delivery tool must use the query_plan_id freshly returned by validation in
the current turn. It must not reuse a plan id from previous conversation context.
After a plan error the model must validate the intended SQL again before querying;
the plugin does not replace or issue a token automatically. Service validation,
single-use consumption and identity/session/app/task binding remain unchanged.

Explicit pre-execution policy errors produce a fixed user-facing card explaining
that the query did not run and that the user can submit the question again.
Consumed/run-limit tokens say 已使用; SQL mismatch says 与 SQL 不匹配. The service's
combined not-found-or-expired code says 已过期或不存在, since the plugin cannot
truthfully distinguish those cases. The card never includes the original SQL,
plan id, raw error text or result rows. Other failure handling remains unchanged.

All errors still use ordinary protected delivery and the existing submitted
receipt. This change adds no corrective-error channel, recovery budget, retained
lock, host capability, automatic retry, host configuration or upstream host patch.
Tests cover all three categories in direct delivery and through an unchanged
real gateway, with independently constructed malicious-looking diagnostics.

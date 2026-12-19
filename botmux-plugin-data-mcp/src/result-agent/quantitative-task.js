import { randomUUID } from 'node:crypto';

const modelFailures = new Set(['result_agent_model_request_failed', 'result_agent_model_request_timeout']);
const retryableFailures = new Set([
  ...modelFailures, 'result_agent_failed', 'result_agent_claude_protocol_invalid',
  'result_agent_claude_inference_failed', 'result_agent_cli_snapshot_failed',
  'result_agent_cli_turn_failed', 'result_agent_cli_process_exited',
  'result_agent_cli_transport_closed', 'result_agent_cli_rpc_failed', 'result_agent_cli_invalid_reply',
]);
// Leave time for CLI startup and a useful attempt inside the original deadline.
const RETRY_MIN_REMAINING_MS = 5000;

/** Reuse the same source and deadline for at most two fresh local attempts.
 * Delivery remains outside this runner; possible external writes forbid replay. */
export function createQuantitativeTaskRunner({ runTask, recoverTask, taskOptions, checkTime, combineAudit }) {
  const frozenEnvelope = JSON.stringify(taskOptions.envelope);
  let retries = 0;
  return async extra => {
    const options = { ...taskOptions, ...extra };
    let accumulated = {}, repair = false;
    const attempts = [];
    const record = (audit, status, errorCode) => {
      attempts.push({ status, ...(errorCode ? { errorCode } : {}), audit });
      accumulated = combineAudit(accumulated, audit, repair);
      return { ...accumulated, resultAttempts: [...attempts] };
    };
    for (;;) {
      try {
        const result = await runTask({ ...options, envelope: JSON.parse(frozenEnvelope) });
        result.audit = record(result.audit || {}, 'succeeded');
        return result;
      } catch (error) {
        let audit = error.resultAgentAudit || {};
        if (options.numericVerification) {
          error.resultAgentAudit = { ...audit, numericStatus: audit.numericStatus || 'failed' };
          if (!audit.numericDrafts?.length) {
            const code = ({result_agent_model_request_failed:'model_request_failed', result_agent_model_request_timeout:'model_request_timeout',
              result_agent_http_401:'authentication_failed', result_agent_http_403:'authentication_failed',
              result_agent_timeout:'overall_timeout', result_agent_cli_stopped:'cancelled', result_agent_parent_disconnected:'parent_disconnected',
              result_agent_claude_inference_failed:'inference_failed', result_agent_cli_turn_failed:'inference_failed',
              result_agent_numeric_verifier_failed:'verifier_failed'})[error.message] || 'output_rejected';
            error.resultAgentAudit.numericDrafts = [{ stage: 'initial', format: 'unavailable', status: 'failed', reasons: [{ kind: 'model', code }] }];
          }
          audit = error.resultAgentAudit;
        }
        const errorCode = /^result_agent_[a-z0-9_]{1,80}$/.test(error.message || '') ? error.message : 'result_agent_failed';
        error.resultAgentAudit = record(audit, 'failed', errorCode);
        if (retryableFailures.has(error.message) && !audit.hostToolEffectsPossible && retries < 2
          && options.config.deadlineMs - Date.now() >= RETRY_MIN_REMAINING_MS) {
          try { checkTime(); }
          catch (stopped) { stopped.resultAgentAudit = error.resultAgentAudit; throw stopped; }
          retries++; repair = true;
          continue;
        }
        // Preserve the existing program-only transport fallback. It does not
        // start another model, query, external write or delivery attempt.
        if (!options.numericVerification || !recoverTask || !modelFailures.has(error.message) || audit.hostToolEffectsPossible) throw error;
        try {
          checkTime();
          const result = await recoverTask({ ...options, envelope: JSON.parse(frozenEnvelope), taskId: randomUUID() });
          result.audit = combineAudit(error.resultAgentAudit, result.audit, false);
          result.audit.numericModelFailure = error.message;
          return result;
        } catch (failed) {
          failed.resultAgentAudit = combineAudit(error.resultAgentAudit, failed.resultAgentAudit || {}, false);
          throw failed;
        }
      }
    }
  };
}

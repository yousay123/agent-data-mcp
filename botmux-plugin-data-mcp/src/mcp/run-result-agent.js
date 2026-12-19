import { runIsolatedResultAgent } from './result-agent-client.js';
import { assertQuantitativeSeal } from '../result-agent/quantitative-verification.js';

export function requestedOutputs(args) {
  if (Array.isArray(args.requested_outputs)) return args.requested_outputs;
  if (args.output_mode === 'excel') return ['excel'];
  if (args.output_mode === 'pdf') return ['pdf'];
  if (args.output_mode === 'chart') return ['chart'];
  if (args.output_mode === 'document' || args.output_mode === 'feishu_doc') return ['document'];
  return ['analysis'];
}

/** Shared analysis entry. Trusted caller/policy construction stays in server.js;
 * evaluation supplies only synthetic rows, with no host tool or delivery. */
export async function runResultAgent(result, args, runtimeConfig, timeoutMs, modelCapacity, context = {}) {
  const queryOrigin = context.queryOrigin;
  // The call site owns this execution fact; caller text and provenance tags
  // cannot select whether this operation performed a query.
  const executionHint = queryOrigin === 'current_query'
    ? '\n\n数据执行事实：本次已由数据服务实际执行查询；当前处理的是这次查询的返回结果。'
    : queryOrigin === 'stored_result'
      ? '\n\n数据执行事实：本次续分析使用已保存结果，未为这次续分析重新执行查询。' : '';
  const originalQuestion = (typeof args.question === 'string' && args.question.trim()
    ? args.question.trim() : '请基于本次查询结果生成用户要求的产物') + (context.questionSuffix || '') + executionHint;
  const authored = await runIsolatedResultAgent({
    numericVerification: context.numericVerification === true,
    evaluationTrace: context.evaluationTrace === true,
    trustedAppId: context.trustedAppId,
    result,
    question: originalQuestion + (context.recoveryHint || ''),
    trustedResourceUrls: context.trustedResourceUrls || [],
    requestedOutputs: requestedOutputs(args),
    analysisDetail: args.analysis_detail,
    resultRequirements: args.result_requirements,
    runtimeConfig,
    pluginHome: context.pluginHome,
    onTestExceptionUsed: context.onTestExceptionUsed,
    timeoutMs,
    modelCapacity,
    executeHostTool: context.executeHostTool,
  });
  if (context.numericVerification === true && !authored.quantitativeSeal) throw new Error('result_agent_numeric_seal_missing');
  assertQuantitativeSeal(authored);
  return authored;
}

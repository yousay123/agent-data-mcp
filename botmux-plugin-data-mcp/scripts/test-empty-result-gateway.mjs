// Optional integration: invoke test-result-delivery.mjs under fenced Bun with
// DATA_MCP_TEST_BOTMUX_ROOT set to an unchanged host checkout with dependencies.
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
export async function testEmptyResultGateway({ pluginRoot, pluginHome, makeEnv, counts }) {
    assert.equal(process.env.BOTMUX_FENCED_RUN, '1');
    const hostRoot = resolve(process.env.DATA_MCP_TEST_BOTMUX_ROOT);
    const root = pluginHome;
    const { mkdirSync, symlinkSync } = await import('node:fs');
    const { pluginHome: hostPluginHome } = await import(hostRoot + '/src/core/plugins/paths.ts');
    mkdirSync(dirname(hostPluginHome('data-mcp')), { recursive: true });
    mkdirSync(pluginHome, { recursive: true, mode: 0o700 });
    mkdirSync(join(pluginHome, 'outbound'), { recursive: true, mode: 0o700 });
    symlinkSync(pluginHome, hostPluginHome('data-mcp'));
    const { Client } = await import(hostRoot + '/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js');
    const { InMemoryTransport } = await import(hostRoot + '/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js');
    const { StdioClientTransport } = await import(hostRoot + '/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js');
    const { PluginMcpGateway } = await import(hostRoot + '/src/core/plugins/mcp/gateway.ts');
    const { protectedResultEgressPolicy } = await import(hostRoot + '/src/core/plugins/mcp/result-egress-policy.ts');
    const { ProtectedMcpTurnLifetime } = await import(hostRoot + '/src/core/plugins/mcp/protected-turn-lifetime.ts');
    const { trustedCallerForScheduledTask } = await import(hostRoot + '/src/core/scheduled-turn-provenance.ts');
    const { ProtectedResultStore } = await import(hostRoot + '/src/services/protected-result-store.ts');
    const { deliverProtectedResult } = await import(hostRoot + '/src/services/protected-result-delivery.ts');
    const scopedEmptyReason='按合成样本的 value 字段求和统计，未超过预设阈值 50';
    const report = [];
    for (const mode of ['empty', 'missing-reason', 'blank-reason', 'matched', 'query-failure', 'plan_used', 'plan_expired', 'plan_mismatch']) {
        const task = { id: 'synthetic_gateway_' + mode.replaceAll('-', '_'), ownerOpenId: 'ou_synthetic', ownerUnionId: 'on_synthetic' };
        const turnId = `schedule:${task.id}:11111111-1111-4111-8111-111111111111`;
        const identity = { turnId, identityTurnId: turnId, caller: trustedCallerForScheduledTask(task, 'cli_synthetic'), sessionOrigin: { bindingId: 'synthetic-binding', runtime: { runtimeId: 'synthetic-runtime', epoch: 1 } }, dispatchAttempt: 1 };
        const env = makeEnv();
        const downstream = new Client({ name: 'synthetic-plugin-client', version: '1' }, { capabilities: {} });
        const transport = new StdioClientTransport({ command: 'node', args: [join(pluginRoot, 'dist/mcp/server.js')], env, stderr: 'pipe' });
        await downstream.connect(transport);
        const store = new ProtectedResultStore(join(root, 'ledger-' + mode));
        const sent = [];
        let hostCalls = 0;
        const lifetime = new ProtectedMcpTurnLifetime({ currentIdentity: () => identity });
        const gateway = new PluginMcpGateway([], env, { resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => identity, protectedResultDeliveryAvailable: () => true, trustedResultStatus: async () => ({ status: 'delivered', messageIds: ['om_synthetic'] }), protectedCallLifetime: call => lifetime.begin(call), trustedResultDelivery: async (input) => {
                hostCalls++;
                input.assertCurrent();
                const receipt = await deliverProtectedResult({ store, context: { appId: 'cli_synthetic', pluginId: 'data-mcp', sessionId: env.BOTMUX_SESSION_ID, turnId, ownerUnionId: 'on_synthetic', chatId: 'oc_synthetic', rootMessageId: 'om_synthetic' }, deliveryId: input.delivery.deliveryId, markdown: input.delivery.markdown, files: input.delivery.files ?? [], assertAuthority: input.assertCurrent, upload: async () => { throw Error('Unexpected synthetic attachment'); }, send: async (_card) => { sent.push(input.delivery.markdown); return 'om_synthetic_' + mode.replaceAll('-', '_'); }, render: markdown => JSON.stringify({ body: markdown }) });
                return { delivered: true, deliveryId: input.delivery.deliveryId, fileCount: 0, messageIds: receipt.messageIds };
            } });
        const client = new Client({ name: 'synthetic-outer', version: '1' }, { capabilities: {} });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await Promise.all([gateway.connect(b), client.connect(a)]);
        await gateway.ensureInitialized();
        const connection = { pluginId: 'data-mcp', server: { transport: 'stdio' }, client: downstream, transport, capabilities: {}, key: 'synthetic', toolTimeoutMs: 600000, pluginDir: pluginHome };
        gateway.toolRoutes.set('deliver_query_result_for_user', { connection, originalName: 'deliver_query_result_for_user' });
        gateway.pluginIds.push('data-mcp');
        // Independently constructed values sum to the model fixture's 30.
        const sql = mode.startsWith('plan_') ? 'SELECT private_synthetic_value FROM synthetic_secret' : mode === 'query-failure' ? 'SELECT missing_synthetic_value' : `WITH sample(value) AS (VALUES (5), (9), (16)) SELECT SUM(value) AS amount FROM sample HAVING SUM(value) > ${['empty', 'missing-reason', 'blank-reason'].includes(mode) ? 50 : 20}`;
        const beforeQueries = counts().queries, beforeModel = counts().modelCalls;
        try {
            const reply = await client.callTool({ name: 'deliver_query_result_for_user', arguments: { sql, query_plan_id: mode.startsWith('plan_') ? 'qplan_error_'+mode.slice(5) : 'qplan_silent_gateway', question: 'Synthetic conditional reminder.', requested_outputs: ['analysis'], ...(mode === 'missing-reason' ? {} : {empty_result_reason: mode === 'blank-reason' ? '  ' : scopedEmptyReason}) } });
            assert.deepEqual(reply, { content: [{ type: 'text', text: '{"status":"submitted"}' }] });
            assert.equal(counts().queries, beforeQueries + 1);
            assert.equal(hostCalls, 1);
            assert.equal(sent.length, 1);
            if (['empty', 'missing-reason', 'blank-reason'].includes(mode)) {
                assert.equal(sent[0], '本轮已查询，结果为空；原因：' + (mode === 'empty' ? scopedEmptyReason : '查询条件未匹配到记录'));
                if (mode !== 'missing-reason') assert.equal(counts().modelCalls, beforeModel);
            }
            if (mode === 'matched') {
                assert(sent[0].includes('amount（合计）：30'));
                assert(!sent[0].includes('结果为空'));
                assert(counts().modelCalls > beforeModel);
            }
            if(mode.startsWith('plan_')) {
                const reason={plan_used:'已使用',plan_expired:'已过期或不存在',plan_mismatch:'与 SQL 不匹配'}[mode];
                assert.equal(sent[0],`# 数据请求未完成\n\n查询计划编号${reason}，本轮未执行查询。可以重新发一次问题再查。`);
                for(const value of ['SELECT','synthetic_secret','987654.32','SYNTHETIC_PRIVATE_PLAN','qplan_error_'])
                    assert(!sent[0].includes(value));
            }
            if (mode === 'query-failure') {
                assert(!sent[0].includes('结果为空'));
                assert(sent[0].includes('query_failed'));
                assert.equal(counts().modelCalls, beforeModel);
            }
            assert(!JSON.stringify(reply).includes('合成条件'));
            const completed = new ProtectedResultStore(join(root, 'ledger-' + mode)).completedFinal('cli_synthetic', env.BOTMUX_SESSION_ID, turnId);
            assert.equal(completed.length, 1);
            report.push({ mode, queries: counts().queries - beforeQueries, sends: sent.length, hostCalls, receipt: 'submitted', durable: true });
        }
        finally {
            lifetime.clear();
            await client.close();
            await gateway.close();
            await downstream.close();
        }
    }
    console.log('unchanged gateway + actual stdio server:', JSON.stringify(report));
}

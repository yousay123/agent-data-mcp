# Claude Code 内网结果执行器验证记录

基线：`8bb6229dedb1a5b8a87b8b8b7900ae84cc94bd09`。范围为 macOS；改动位于 Data MCP 插件，未修改宿主 Botmux，未部署、重启或运行生产查询。

## 最终行为

- 宿主私有配置新增 `DATA_MCP_RESULT_CLI_KIND=claude`，配合实际 Claude CLI 路径选择内网执行器。缺省仍为 Codex，不根据外层智能体类型推断。
- Claude 使用 stream-json 与普通 Bash/Read/Write/Edit/Glob/Grep 工具；完整进程受 sandbox-exec 限制。模型仍自主选择计算、图形、文件和正文，不新增业务模板或产物协议。
- 本地桥接把 Messages 转为内网 Chat Completions，保留工具、原始字符串、图片和工具结果。真实模型凭据不进入 CLI，CLI 只持有本任务网关令牌。
- 可选飞书工具通过受控 HTTP MCP 复用既有宿主身份、权限、确认和操作账本。原有输入完整性、固定 reply.md、不可变附件快照、绝对截止及收据交付保持共用。
- 非 macOS 明确拒绝本次新增 Claude 执行器；原 Codex 平台路径保持现状。机器级 Claude managed-settings 存在时明确拒绝，不绕过其要求。

## 异常复核发现与修复

| 级别 | 场景与探针证据 | 修复与回归 |
| --- | --- | --- |
| P1 | 工具执行期没有公共绝对截止。截止 1000ms，Bash 睡眠 3 秒，1709ms 仍未结算，3401ms 才失败。 | timer 移到 CLI 分支外。真实 Bash 写启动 marker 后推进父进程假时钟，任务立即按原截止结束、删除任务目录；删除该守卫后测试失败。 |
| P1 | 同一批次首个写调用合法、第二个工具参数为畸形 JSON，首调用已经执行，任务还可恢复成功；effects=1、requests=2。重复 tool-call ID 也可触发两次执行。 | 整批参数与唯一 ID 全部校验后才发出任何 tool_use；协议失败立即终止任务。两个场景修后均 effects=0、requests=1、固定失败；移除批次校验或唯一 ID 守卫均使回归失败。 |
| P2 | 图片结果先于并行 Bash 返回，转换为 tool、user(image)、tool，违反上游工具结果连续性。 | 工具结果全部连续输出后再发送图片，保留图片数据。恢复错误排序后协议回归失败。 |
| P2 | 配置 maxAttempts=1，上游持续 503 时 Claude 自动发出 5 次请求。 | 显式设置 CLI 重试上限。真实 CLI 遇 503 仅一次上游请求；移除设置后回归失败。 |

另验证了人工取消等待中的受控工具，再返回晚 ACK：只执行一次，任务停止，审计保留可能已有副作用的状态，不能借迟到结果重入。

## 实际验证

环境：macOS Apple Silicon，Node 24.22.1，Claude Code 2.1.296，Codex CLI 0.171.0。本机所有探针与测试均通过现有 Botmux `scripts/fenced-run.ts` 执行；仅使用合成数据和本地假模型服务。

在插件目录执行（BOTMUX_SOURCE 指向实际宿主源码目录）：

```sh
bun "$BOTMUX_SOURCE/scripts/fenced-run.ts" -- npm test
bun "$BOTMUX_SOURCE/scripts/fenced-run.ts" -- npm run test:claude
```

真实 CLI 测试通过 `DATA_MCP_RESULT_CLI_PYTHON` 显式配置 Python，与生产执行器保持一致。
默认在宿主解析 `python3` 的 `sys.executable`，避开 macOS 系统转发壳；可用
`CLAUDE_TEST_PYTHON=/absolute/venv/bin/python3` 选择已有结果 venv，保留该入口及其 venv 身份。
测试配置只读放行所选 Python 的运行目录；非标准依赖仍用 `CLAUDE_TEST_READONLY_ROOTS` 显式提供。
无需把 venv 的 bin 提前加进宿主 PATH；生命周期测试也使用同一配置，Python PATH 专项保留未配置时失败的对照。

- `npm test`：构建、manifest/产物校验及默认完整回归通过，包含新增 Claude 协议测试。
- `npm run test:claude`：真实 Bash、PNG Read 与图片传输、正文文件/附件快照、受控 HTTP MCP 单次执行、真实结果 worker IPC 与容量预检、假时钟绝对截止、人工取消、重试限制、畸形/重复工具批次零执行均通过。
- 原 Codex `test-native-cli.mjs`、`test-native-parent-cleanup.mjs`、配置显式测试变量后的 `test-native-profile.mjs` 通过。
- `git diff --check` 通过。

可选完整 `test:native` 未全绿：`test-native-runtime.mjs` 在 isolated 场景对任务目录应立即为空的断言失败。相同命令在未修改的基线提交也同样失败；本轮不把这个既有延迟清理断言计为通过，也不扩大改动范围修复它。

## 真实边界

- 本次没有调用真实内网模型、业务数据或飞书投递；合成 PNG 传输成功不证明真实模型的视觉或分析正确性。目标模型与目标机器需要另行验收。
- macOS 下主动通过新 session 脱离进程组的子孙进程仍存在既有清理局限；原 Codex 与 Claude 均已用合成探针复现。网关关闭和 OS 沙盒仍生效；不能宣称本次已解决任意 daemonized 子进程回收。
- 代理 fake-IP 不属于 CLI 适配。保留现有私网解析检查；真实模型域名若被解析为代理假 IP，需由环境负责人修复网络解析，不能绕过检查。

协议依据：[Claude CLI 参考](https://code.claude.com/docs/en/cli-reference)、[环境变量参考](https://code.claude.com/docs/en/env-vars)。

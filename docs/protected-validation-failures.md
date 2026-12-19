# 受保护校验失败诊断

插件保留服务端脱敏诊断；宿主是否继续投影以实际部署版本为准。

兼容投影路径的受保护校验失败仅返回 `status=validation_error`、`issue_codes`、`retryable`，以及可选的 `ck_error_name`、`ck_error_code` 和服务端脱敏的 `masked_message`。具备旧标识符投影能力的宿主还可接收有界 `sql_identifiers`。成功格式和单模型原有字段保持不变。

错误名使用 `^[A-Z][A-Z0-9_]{0,63}$` 格式，不维护引擎错误名放行清单；数字码必须能被 JavaScript 安全整数表示。分类限定为 sql_error、parse_error、permission_denied、datasource_error、datasource_unreachable、datasource_timeout、resource_limit_exceeded、internal_error。未知分类、格式错误或未完整呈现的原因回退为不透明状态，由网关拒绝透出。

兼容回执优先保留服务端 `masked_message`，仅接受非空字符串且不超过 300 个 JavaScript 字符单元；缺失、类型不符、空串或超长时按已校验分类生成固定摘要。嵌套 issues 只有一个共同诊断时才带入扁平回执，不同诊断仍用固定摘要。原始 message、SQL、表和数据行不进入此投影。

后端词法脱敏仅保留首行首句、去堆栈、最多 300 字符，替换引号内容、数字、十六进制、UUID、日期时间和非 ASCII 字符，剩余单词限于本次 SQL 标识符与诊断词表。字符串和注释不构成 SQL 标识符。单模型路径保持独立再次脱敏；dual 的旧策略仍不新增自由文本字段。兼容 receipt-only 路径信任数据服务已完成此脱敏，不再把其诊断替换为固定摘要。它保留修 SQL 所需的列或函数标识，不代表零信息输出，也不证明恶意诊断无法编码信息。

通用工具失败与 SQL 校验共用投影模块。通用 `error_code` 按 `^[a-z][a-z0-9_]{0,63}$` 格式保留，前后空白不接受；未知格式使用 `request_failed`。固定提示目录只决定 message，不决定错误码是否保留；没有对应提示时使用通用说明，不回显上游 message。受保护提交工具仍优先只返回 submitted。

宿主兼容限制：上游 botmux #5116 的独立投影仍重新生成固定摘要，即使插件保留 masked_message，经过该宿主后详细诊断仍会丢失。合成探针已复现“Unknown identifier synthetic_column”变成“SQL expression is invalid”。本 PR 仅修改插件，不修改或发布宿主；不能仅凭插件测试宣称外层模型已收到该诊断。

预检最多读取 16 KiB 加一个截断检测字节。超时、断连、声明长度不符、无效 UTF-8 或超限正文不生成后端词法摘要。有限长度的正文替换当前连接密码后仅留在后端内存的 Pydantic 私有上下文，模型响应不序列化该属性。服务端审计 `probe_error_details` 只接受预检 ID 和布尔型正文完整性／读取失败标记，不写入错误正文或词法摘要。既有共享 stderr 不能作为结果原文的隔离审计存储；如需完整原文留存，必须另行设计独立访问边界和留存策略。本补丁不新增原文落盘。

当前实现对不完整正文使用空串分类：超过 16 KiB 时返回 datasource_error，后端 ck_error_code、ck_error_name、masked_message 均不提供；有无 Content-Length 都一样。受保护输出可根据该分类生成固定摘要，但不能因此声称已恢复数字码或真实错误原因。这是仍需独立处理的诊断精度限制。

错误名仅从完整正文末尾的 `(NAME) (version …)` 引擎 trailer 提取。该解析依赖可信引擎将真实 trailer 追加在响应体末尾，且之后没有 SQL 可控内容；格式本身不能认证来源。没有符合格式的 version trailer 时不提供错误名，分类可能降级为 datasource_error，不能推广为所有引擎版本都受支持。

测试仅用独立合成 SQL、日期、数值与名称。覆盖 CAST 子查询、throwIf、自定义未加引号/中文消息、日期转换、IN/比较字面量、标点/词表/别名编码，以及真实插件 RPC；宿主限制使用独立合成探针核对。它们不代表已执行真实引擎查询或完成 TEST 实机验收。

## 宿主声明式插槽的迁移准备

构建产物 `dist/mcp/protected-result-tools.example.json` 是供宿主管理员审核的
`protectedResultTools` 配置片段。它包含现有 16 个工具的分类、状态可见性、
历史资源遮蔽以及版本 1 的校验状态投影。安装插件不会自动启用该配置。
原有宿主及既有会话继续使用原规则；在支持对象式声明的宿主中，该片段也
保留默认兼容策略的优先级。

目前通用投影仅支持标量，旧投影仍提供经宿主核对请求的 `sql_identifiers`。
插件在最终回执出口按宿主为本次工具调用注入的可信能力选择格式。
旧宿主继续获得 `ck_error_name`、`ck_error_code`，有旧标识符能力时保留
原有 `sql_identifiers`。候选通用标记 `protected_status_projection_v1`
对应模板中的 `engine_error_name`、`engine_error_code` 和固定诊断摘要。
两种能力同时存在时，拒绝失败诊断；缺少通用标记时沿用旧格式。
单模型及双模型非受保护回执不受此选择影响。当前标记名称与标量接线
仍待宿主确认，通用投影暂不发送标识符数组。
本片段不设置 `replaceHostDefaults`。在宿主支持逐工具能力和等价的请求绑定
标识符诊断之前，保留宿主默认兼容策略；接口确定后先在新会话验证成功、
失败、状态、未声明工具拒绝及历史索引的回读保护，再退出兼容默认。

回退时恢复此前宿主配置，并使用原冻结策略的新会话验收。
现有会话的冻结策略及已投递索引不做自动改写；不要通过回退放开历史资源。

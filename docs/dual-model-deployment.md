# Data MCP 双模型部署与更新说明

更新日期：2026-12-01。本文只记录当前实现与部署要求，不保留开发过程或历史测试案例。

## 1. 当前结果与发布状态

Data MCP 已在独立基线实现单/双模型配置切换；本机正式插件的双模型真实业务已验收，包含查询、同结果续办、正文/附件、VChart 交互图，以及机器人创建多维表格后转交。此使用验收不等于所有客户端、模型、机器及任意业务结果均已验证。

发布路径统一为 `yousay123/agent-data-mcp` 的 main，单双模型共用一份代码，按 Bot 配置选择模式。部署时从 main 拉取并记录准确提交、构建哈希与实际加载版本。

合并评估发现一个遗留并发限制：同一用户/app/session 的两个 MCP 进程并行修改结果缓存时，旧进程的 touch/replace 仍可能覆盖新 generation。单进程组件回归通过不能排除该竞争。此问题在原 main 已存在，当前候选仍未修复；不要宣称跨进程并发替换已完整封堵，不要在新旧 MCP 重叠运行时进行业务测试。

Botmux 上游 `deepcoldy/botmux` 的 master `01dc36d7439ba1f5c67fcb7969182c06acc1bec2` 已有受保护投递、receipt-only Gateway、受保护消息/资源存储和读取拦截；保护档位明确支持 macOS 与 Linux。当前主线仍未包含本文资源通道使用的通用确认桥接，以及图片逻辑名保留修补。仓库中的两份宿主补丁已对该主线对应文件通过 `git apply --check`，这不等于已经上游合并、发版或在新机器验收。

## 2. 组件与职责

| 组件 | 要安装什么 | 用途 |
| --- | --- | --- |
| 编排智能体 | 已有 Claude Code / Codex 等 Botmux CLI | 理解问题、明确口径、查元数据、生成只读 SQL；双模型下不读取结果正文或文件 |
| Data MCP Python 服务 | Python 3.11+，本仓库 Python 包 | 权限、只读 SQL、数据源、签名快照、查询计划与单次执行 |
| Data MCP Botmux 插件 | Node.js 22.13+、构建后的插件 | 可信调用绑定、受控结果、内网加工、宿主交付与安全状态 |
| 内网结果执行器 | Codex CLI 或 Claude Code CLI，按 `DATA_MCP_RESULT_CLI_KIND` 明确选择 | Codex 使用 app-server；Claude 使用 stream-json 和任务级 OS 隔离；均连接内网模型，独立于外层编排 CLI |
| 结果 Python 环境 | 独立 venv，matplotlib、openpyxl、Pillow | PNG、Excel 和图片嵌入；是按需产物依赖，不是 Python 查询服务的必装依赖 |
| Botmux 宿主 | 包含受保护投递能力的构建 | 原话题投递、安全收据、读取隔离、身份与生命周期 |
| 飞书资源通道（可选） | 通用确认桥接、私有授权库、受控 Lark CLI | 让内网 Agent 复用普通飞书接口，机器人创建/写入后转交 |

普通非数据问题保持原智能体链路。单模型将受限查询结果交给编排模型加工；双模型把结果交给隔离的内网 Agent，编排模型只收安全收据。计算、图表、文件和正文均由智能体用通用工具组织，没有专用业务绘图协议。

## 3. 安装源码与 Python 环境

在独立 clone 中操作，不在运行安装目录直接修改源码。将下列 REF 替换为维护方已发布并核验的提交；main 合并前不能假定 main 已包含双模型候选。

```sh
git clone https://github.com/yousay123/agent-data-mcp.git data-mcp
cd data-mcp
git checkout <APPROVED_REF>
git rev-parse HEAD
python3 -m venv .venv
.venv/bin/python -m pip install .
python3 -m venv .venv-result
.venv-result/bin/python -m pip install matplotlib openpyxl Pillow
cd botmux-plugin-data-mcp
npm ci
npm run build
npm run validate
```

Python 服务的基础依赖由 `pyproject.toml` 安装：cryptography、fastapi、mcp、pydantic、pydantic-settings、pymysql、sqlglot、structlog、uvicorn。只有采用 JDBC 执行器时才安装 `.[jdbc]`，并另配 JVM/JDBC driver；`tchouse_c_http` 不因此要求安装 JDBC。开发测试可安装 `.[dev]`。pandas 不是运行必需；若具体脚本使用它，应事先在结果 venv 安装。

结果环境与服务环境分开：服务环境接触数据连接依赖，不能把它或其配置目录整体授权给结果模型。macOS 使用已安装且许可使用的中文字体；Linux 配置可用的 CJK 字体。记录实际 Python/库/字体版本。VChart 原生交互图本身不依赖 matplotlib，也不需要另开公网图表服务。

正常部署使用 copied install，不使用 `--link`。已有部署先备份当前插件、宿主私有配置及构建哈希；重装后逐项检查私有组件是否仍在，不从其它机器复制凭据、app-scoped open_id 或旧结果缓存。

## 4. 参数文件与放置位置

| 文件/位置 | 内容 | 规则 |
| --- | --- | --- |
| `~/.config/agent-data-mcp/env` | Python 数据服务和结果模型的机器级配置 | 普通文件，权限 600；真实值只由部署方填写，不入 Git、不发群、不 source/export 到智能体 |
| `DATA_MCP_ENV_FILE` | 上述文件的绝对路径覆盖 | 指向同一部署的私有配置，不是文件内容 |
| Botmux 实际使用的 `bots.json` 中目标 Bot 条目 | protectedResults、sandbox、pluginRuntime 等 | 只合并到目标条目，保留原 CLI、应用、owner 和其它配置；不覆盖整份文件 |
| `<PLUGIN_HOME>/private/` | 私有授权库、受控 CLI、宿主描述符 | 目录 700，文件 600 或更严，不用软链/硬链；不可向模型开放 |
| 独立结果 Python venv、字体等公共依赖目录 | 可公开的执行/绘图依赖 | 通过 READONLY_ROOTS 精确只读授权，不授权整个 HOME、配置、源码仓库或结果存储 |

`PLUGIN_HOME` 是该机器真正安装的 data-mcp 插件目录，常见为 `~/.botmux/plugins/data-mcp`；以实际安装为准。不要把源码根目录当插件安装目录。服务 runner 的 env 格式为每行 `KEY='literal'`，不要重复键，不嵌入单引号，不使用 shell 展开；路径示例中的占位符须换成绝对路径，不能期待 env 解析器展开 `$HOME`。

## 5. 机器级参数

结果模型配置参考 `botmux-plugin-data-mcp/examples/dual-model.host.env.example`，再合并到现有机器级 env；它不是完整数据源配置，不能单独覆盖原文件。使用仓库 `.env.example` 配置已有数据源；下表为部署必须理解的键。保留原有账号解析 SQL、权限映射和元数据配置，不用几项模型参数覆盖整份 env。

| 参数 | 必要性与含义 |
| --- | --- |
| `DATA_MCP_SERVICE_API_BIN` | Python venv 中 `agent-data-api` 的绝对路径；或使用下一项推导 |
| `DATA_MCP_RUNTIME_HOME` | 与上项二选一；其 `.venv/bin/agent-data-api` 必须存在 |
| `DATA_MCP_HTTP_SOCKET_PATH` | 服务监听 Unix socket，默认 `~/.cache/agent-data-mcp/run/api.sock` |
| `DATA_MCP_SERVICE_SOCKET_PATH` | 插件调用同一服务的 socket；与上一项实际位置一致 |
| `DATA_MCP_INTERNAL_AUTH_TOKEN` | 部署本地的服务认证密钥；仅私有 env，不放进插件进程环境 |
| `DATA_MCP_ENABLED_DATASOURCES` | 实际启用的数据源，如 `tchouse-c` 或 `tchouse-c,dlc` |
| `CREDENTIAL_PROVIDER` / `QUERY_EXECUTOR` | 生产使用真实账号解析与执行器；示例的 memory/dry_run 不代表能查生产 |
| `TCHOUSE_C_JDBC_BASE_URL` / `TCHOUSE_D_JDBC_URL` | 本机数据源/账号解析连接入口，不复制别人的真实地址 |
| `TCHOUSE_D_USERNAME` / `TCHOUSE_D_PASSWORD` / `TCHOUSE_D_CREDENTIAL_SQL` | 使用 tchouse_d 账号解析时配置；SQL 以 union_id 为参数，返回规定的账号/密码别名 |
| `METADATA_PROVIDER` / `DATA_MCP_METADATA_SNAPSHOT_TABLE` | 使用实际元数据提供方式和签名快照来源表 |
| `DATA_MCP_PERMISSION_MAPPING_FILE` | 可选的权限映射查询白名单私有 JSON 绝对路径；未配置或校验失败时关闭映射直返 |
| `DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES` | 可选的机器级私有完整节点清单，启用前须逐台机器核验所有节点连通性，见下方权限元数据章节 |
| `DATA_MCP_RESULT_BINDING_HMAC_KEY` | 至少 32 字符的部署本地高熵密钥；不得跨机器随意复制或运行中更换 |
| `DATA_MCP_NUMERIC_VERIFICATION_TEST_APP_ID` | 可选，启用数字来源核对及本机诊断归档的机器人应用 ID 名单。可填单个，也可用英文逗号分隔多个，如 `cli_examplea,cli_exampleb`。忽略每项两端空白，每项均须匹配 `^cli_[a-z0-9]+$`。未配置、空项或任一非法项都会关闭整份名单。仅对宿主确认且 app ID 精确在名单内的受保护结果生效 |
| `DATA_MCP_RESULT_MODEL_ENDPOINT` | 内网模型的完整 Chat Completions endpoint，供分块与 Claude 正常推理调用；Codex 正常执行还访问同源 `/v1/responses`。不是外层主模型地址 |
| `DATA_MCP_RESULT_MODEL_ALLOWED_HOSTS` | 上项精确 hostname 的逗号列表；不能写通配或借代理假 IP 绕过私网检查 |
| `DATA_MCP_RESULT_MODEL` | 可选；配置时传精确模型名，未配置时对话和分词请求均不传 model，由推理服务选择部署模型。服务返回的模型名按现有白名单写入审计 response_model |
| `DATA_MCP_RESULT_MODEL_API_KEY` | 内网服务要求认证时的裸 Key，仅私有 env；不填写 Bearer 前缀 |
| `DATA_MCP_RESULT_MODEL_TOKENIZE_ENDPOINT` | 必须，同源 tokenizer；真实响应须提供 count 和 max_model_len |
| `DATA_MCP_RESULT_CLI_KIND` | `codex` 或 `claude`；缺省为 `codex`，不从外层 Bot 类型或可执行文件名推断 |
| `DATA_MCP_RESULT_CLI_BIN` | 与 KIND 对应的已安装 CLI 绝对路径；不配置时分别使用 PATH 中的 codex / claude |
| `DATA_MCP_RESULT_CLI_PYTHON` | 结果 venv 的 Python 绝对路径 |
| `DATA_MCP_RESULT_CLI_READONLY_ROOTS` | JSON 绝对路径数组；包含实际 Python 基础运行库、结果 venv/包、字体等必要公共依赖 |
| `DATA_MCP_RESULT_CLI_PREVIEW_COMMAND` | 可选，已有本地非发送预览命令的 JSON argv；没有就不设置 |
| `DATA_MCP_RESULT_MODEL_MAX_TOKENS` / `DATA_MCP_RESULT_MODEL_MAX_TOKENS_CAP` | 可选响应预算，须与实际模型能力匹配；不是输入上下文窗口 |
| `DATA_MCP_RESULT_MODEL_ENABLE_THINKING` / `DATA_MCP_RESULT_MODEL_TEMPERATURE` | 可选，按真实 provider 契约设置；不保证任意模型都支持 |
| `DATA_MCP_RESULT_MODEL_REQUEST_TIMEOUT_MS` | 单次 provider 请求上限，默认 300000；受同一总截止约束 |
| `DATA_MCP_RESULT_MODEL_MAX_CONCURRENCY` | 可选正整数；同一插件安装下所有 worker 共用的本机推理请求上限，未配置时不限制。各机器独立配置，不跨机器协调 |
| `DATA_MCP_RESULT_MODEL_MAX_ATTEMPTS` | 默认 2，允许 1–4；不是无限重试 |
| `DATA_MCP_RESULT_IDLE_TTL_MS` / `DATA_MCP_RESULT_ABSOLUTE_TTL_MS` | 结果默认闲置 24 小时、绝对 7 天；不代表允许未知写入重放 |
| `DATA_MCP_RESULT_MAX_BYTES` / `DATA_MCP_RESULT_MAX_OWNER_BYTES` / `DATA_MCP_RESULT_MAX_TOTAL_BYTES` | 结果缓存容量，可按宿主资源设置，不移除容量边界 |

DLC 仅在启用时配置：`DATA_MCP_DLC_REGION`、`DATA_MCP_DLC_CATALOG`、`DATA_MCP_DLC_DEFAULT_DATABASE`、`DATA_MCP_DLC_DATA_ENGINE_NAME`、`DATA_MCP_DLC_PRINCIPAL_MAPPING_FILE`、`DATA_MCP_DLC_AUTH_MODE`；使用 `signer` 时配置 `DATA_MCP_DLC_SIGNER_URL`/`DATA_MCP_DLC_SIGNER_TOKEN_FILE`，使用现有 Skill 时配置 `DATA_MCP_DLC_TC_CALL_PATH`、`DATA_MCP_DLC_TC_CALL_ENV_MODE`、`DATA_MCP_DLC_TC_CALL_SHELL`。具体适配和区域限制以仓库 `.env.example` 与现有数据源配置为准，不因开启双模型改变数据授权。

Codex 内部 CLI 通过桥接访问同一 origin 的 `/v1/responses`，要求真实流式 Responses 支持。Claude Code 使用任务内的 Messages → Chat Completions 流式桥接，包括普通工具调用、工具结果与内嵌图片；不要求模型服务另行提供 Anthropic endpoint。两者的分块兜底仍使用配置的 Chat Completions endpoint，tokenizer 必须同源并返回真实容量。HTTP 连通不等于原生 CLI 的完整工具循环已验收。

配置并发上限后，CLI 和分块分析在每次实际推理请求前争用插件数据目录下的文件锁；请求结束即释放，每次重试重新获取。使用现有 Python 运行时的 `fcntl.flock`，支持 macOS 和 Linux，不新增常驻服务或 IPC 协议。等待计入原有总截止时间，超时仍报原有超时错误；短暂轮询不保证严格先来先到。进程退出会关闭锁的持有管道，由系统释放名额。

审计中的 `queue_wait_ms` 记录累计等待时长，`queue_bypass_count` 记录名额机制故障后放行的次数；不记录锁路径或故障原文。目录不可写、Python 不可用、配置无效等故障会放行请求，避免性能保护导致查询失败。因此故障期间不保证并发上限。未配置时不创建锁文件、不启动锁 helper，也不新增这两个审计字段。每台机器应使用同一份并发配置；配置调整建议在当前请求结束后进行。

### 使用 Claude Code 作为内网执行器

在宿主私有 env 中合并 `DATA_MCP_RESULT_CLI_KIND='claude'` 和对应 `DATA_MCP_RESULT_CLI_BIN`；原有模型、tokenizer、Python/字体与结果权限配置继续沿用。不要切换外层生产 Bot 的 CLI，不复制个人 Claude 登录或凭据。

配置绝对路径 `DATA_MCP_RESULT_CLI_PYTHON` 后，Claude 子进程自动优先使用该 Python 所在的 bin 目录；普通 `python3` 命令因此使用结果 venv。保留 venv 的入口路径，不把 Python 软链解析为基础解释器；CLI 本身仍按原配置/PATH 选择。这个修正不改变宿主 PATH 或沙盒授权，不再需要为 PATH 额外包装 Claude 启动脚本；未配置绝对 Python 路径时保持现有 PATH 行为。

Claude 进程仅持有一次任务的本地网关令牌，真实模型凭据保留在宿主桥接中；普通 Bash/Read/Write/Edit/Glob/Grep 用于自主分析、图表和文件。可选 `lark_cli` 继续通过受控 MCP 网关进入现有宿主身份、权限、防重放与确认路径，不获得宿主凭据或任意外网访问。新增结果路径复用既有输入完整性校验、固定 reply.md、不可变附件快照、绝对截止与受控投递。

本轮 Claude 适配仅支持 macOS，沙盒使用 sandbox-exec，覆盖整个 Claude 进程及其工具，不仅是 Bash；只开放本任务的推理/MCP 网关端口。其它平台明确拒绝此新执行器，原有 Codex 路径保持现状。缺依赖或无法执行隔离就失败，不回退为非隔离运行。已有机器级 Claude managed-settings 时明确拒绝，须先实现并验证兼容其要求的启动方式，不能静默绕过。

`node scripts/test-claude-protocol.mjs` 为无真实模型的协议回归；`node scripts/test-claude-cli.mjs` 需要真实 Claude CLI 和 OS 沙盒，使用合成数据、本地假模型与真实工具执行验证。通过 `CLAUDE_TEST_READONLY_ROOTS` 提供测试机器实际的公共运行库数组，不能指向 HOME 或私有结果/配置目录。测试不代替目标机器真实内网模型的工具及看图验收。

上下文容量由 tokenizer 的真实 `max_model_len` 取得，再传入内部 CLI；单改 max_tokens 不会扩大服务端窗口。模型不支持图片时，view_image 开关或传输计数也不能证明实际看图成功。

## 6. 按 Bot 开启双模型

将以下字段合并到目标 Bot 条目；不要删掉原有配置。工具总超时采用当前插件声明的 1200000ms，内部预留传输和审计余量；数据库查询超时、单次模型请求超时仍各自生效。

```json
{
  "plugins": ["data-mcp"],
  "sandbox": "oncall",
  "protectedResults": true,
  "larkToolBinding": true,
  "pluginRuntime": {
    "data-mcp": {
      "env": {
        "DATA_MCP_MODEL_MODE": "dual",
        "DATA_MCP_RESULT_DELIVERY_READ_POLICY": "receipt-only"
      },
      "toolTimeoutMs": 1200000
    }
  }
}
```

完成机器级 env 和目标 Bot 配置后，在已构建的插件源码目录运行：

```sh
npm run pack:compat -- <PRIVATE_PACKAGE_DIR>
botmux plugin install "file:<ABSOLUTE_COMPAT_ARCHIVE>"
botmux plugin enable data-mcp --bot <BOT_NAME_OR_INDEX>
```

兼容归档使用当前源码构建，保留原插件标识及旧安装名称，具体文件名以打包输出为准。全新安装也可从已构建目录使用 `botmux plugin install .`。

模式默认仍为 single；要双模型必须显式配 dual。双模型失败不会自动转单模型。回退由维护方配置 single，并核对其结果可见性政策；已经见过业务数据的旧上下文不能因切换配置被“清除”。其它 Bot 的模式不随本条配置变化。

受保护宿主需同时满足显式 sandbox、凭据隐藏、managed Lark binding，以及实际 Gateway 的 `result_delivery_receipt_only_v1` 能力。配置文件写对不等于运行已生效。更新后在空闲窗口冷恢复目标会话/插件进程，确认旧进程已退出，再接业务；不要为了本任务直接重启所有 daemon。若安装方式只能影响共享宿主，先明确其它 Bot 的加载范围。

入口拒绝时，投递和状态工具可以返回 `failed` 及固定错误码。例如 `protected_result_host_required` 表明当前会话缺少宿主受保护投递能力，这次调用未开始取数。插件会在本机记录拒绝阶段和固定码。正常交付和下游状态仍由受保护宿主管理，不能依据 `submitted` 或 `unknown` 自动重发。

### 可选：迁移至宿主通用声明

确认目标宿主含 Botmux #5563、#5620 后，从插件构建产物读取
`dist/mcp/protected-result-tools.example.json`。管理员审核完整工具声明后，将其合并到
目标 Bot 的 `protectedResultTools`，只在确认灰度切换时为其中 `data-mcp` 对象设置
`replaceHostDefaults: true`。未显式切换的宿主继续使用兼容投影。先以新话题验收成功计划、
请求绑定的失败诊断、受控投递、状态、未知工具拒绝以及历史回读遮蔽，参考
[受保护校验失败诊断](protected-validation-failures.md)。所有部署切换验收后才能移除宿主兼容默认；
旧索引兼容回读规则须保留到历史记录不再需要读取。配置变更和生产切换应在批准的维护窗口执行。

既有话题保留创建时的 `protectedResults`，插件重新启动可能已读取新的双模型设置。切换前盘点未结束且没有受保护投递能力的旧话题，通知用户在新话题发起查询。用新话题完成同一真人账号的查询和受控投递冒烟后再扩大范围。普通冷恢复保留既有话题的安全配置。

### 只看回执时的 ClickHouse 权限元数据

- `inspect_ck_subjects_by_table`、`inspect_ck_resources_by_subject` 和定时专用的 `audit_ck_default_role_baseline` 可将成功的固定模板审计结果直接返回编排模型。沿用数据服务的可信调用身份、审计白名单、目标范围、速率与审计范围限制。已绑定调用人的结构化不确定结果可返回审计编号、目标主体或表以及受控的节点说明；越界字段和传输故障沿用脱敏回执。
- 权限查重先调用 `validate_sql_for_user`，再用同一 SQL 和计划 ID 调用 `run_ck_permission_metadata_for_user`。数据服务按 SQL 结构判定，允许单独查询 `system.users` 的 `name`、`default_roles_all`、`default_roles_list`、`default_roles_except` 白名单，以及对明确库名和表名查询 `system.tables` 的 `database`、`name`、`engine`。允许安全的计数和固定值存在性检查，并支持下方可选的精确键映射直返配置。其它 SQL 继续通过 `deliver_query_result_for_user` 交给结果 Agent。
- 上述直返使用提问人本人的数仓账号，结果限于账号、角色、授权关系及表存在性等权限元数据。业务表行仍由内网加工和受控投递；权限元数据仍按原有访问权限使用。单模型继续走既有查询入口。
- 表权限审计按 `permission_class` 区分 `full_table`（整表可查）、`partial_columns`（仅部分列）和 `revoked`（现有授权证据下已回收或不可达）。`granted_columns` 给出显式可查列。`excluded_columns` 给出广域授权的撤回列，该类结果表示除列清单外可查。整表授权与列授权同时存在时，结果仍可为 `full_table`，并带 `has_column_grants`。反查主体时，`effective_table_access` 汇总已明确记录的表，原 `grant` 条目仍保留原授权来源和范围。
- `has_access` 保持整表访问的含义。审计只证明返回范围内各节点所见的 SELECT 授权闭包，角色是否默认启用仍要查 `active_by_default`。实际行级访问、未枚举的库级资源和跨节点一致性须按返回的审计范围判断。未知授权结构给出 `inconclusive`，并附 `audit_id` 与结构化节点错误。
- 升级前在每一台目标数据服务机器分别检查全部节点的实际 HTTP 端口连通性。以两个节点均使用 8123 为例，在该机器的私有终端执行，两个值均由管理员从部署清单填写：

  ```sh
  nc -z -w 3 <NODE_ONE_HOST> 8123
  nc -z -w 3 <NODE_TWO_HOST> 8123
  ```

  两条命令都成功才进入完整节点配置与身份拓扑验收。任一节点不可达时保持该机器的 `DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES` 为空，先排查网络并复测，不写入残缺节点清单。逐台记录是否可达及是否启用；实际地址和节点名只存放在本机私有配置或受控运维记录。TCP 成功只说明端口连通，仍需验证实际 HTTP(S) 入口、拓扑和可信调用人的授权视角。
- `DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES` 为空时保留 `single_endpoint`（入口节点视角）；本配置启用后才允许 `configured_cluster` 结论。由数据服务管理员在私有环境配置完整节点清单，不接受工具参数传入。配置样例（纯合成）：

  ```json
  {"cluster":"sample_cluster","nodes":[{"shard":1,"replica":1,"hostname":"sample-one","endpoint":"http://first.example.invalid:8123/"},{"shard":1,"replica":2,"hostname":"sample-two","endpoint":"http://second.example.invalid:8123/"}]}
  ```

  `shard`、`replica` 必须与 `system.clusters` 中的完整集群记录对应，`hostname` 是实际 `hostName()` 返回值，`endpoint` 是节点专属 HTTP(S) 入口。不得配置负载均衡地址、账号或密码；逐节点复用可信调用人的凭证。节点集合最多 64 个。入口及各节点的拓扑、实际主机身份、调用账号、版本与系统表结构均须核验。每次元数据读取也校验主机和账号，包括空结果。任何节点不可达、配置不全、身份不符、结构异常或结果超限均为 `inconclusive`。
- 主体反查在完整集群证据下额外返回 `resource_metadata_anomalies`。`orphan_grant` 表示所有已验证节点均无该显式 ACL 记录对应的表；`partial_presence` 表示部分节点有表，`present_on`/`missing_on` 为分片和副本序号组成的节点标签。记录含正向授权与回收记录，实际权限类别仍以原始授权证据为准。存在异常时结论为 `partial`，不会把缺表节点当成有实际表访问能力。调用人必须具备相应表的元数据可见权限，否则空结果无法证明表不存在，返回 `resource_visibility_unproven`。核对是一次有界只读检查，不会修改权限或表，不提供自动缩权操作。
- 全节点记录完全一致时仅传一份明细，`identical_nodes` 包含全部验证节点标签，`node_fingerprints` 是各节点排序记录的 SHA-256。调用方通过下表选择明细位置。省略标记表示重复明细的传输位置，不能视为无授权。节点差异时不压缩，各节点完整明细和差异照常返回。

  | 工具与形态 | results | node_results |
  | --- | --- | --- |
  | 主体反查，集群节点一致 | 空数组，`results_omitted=see_node_results` | 一个代表节点的完整记录 |
  | 表持有者查询，集群节点一致 | 完整记录 | 一个代表节点标签及空数组，`node_results_omitted=see_results` |
  | 集群节点存在差异 | 空数组 | 每个节点完整记录 |
  | 单入口模式 | 原有明细 | 原有单入口明细 |

  主体反查的节点记录并集语义保持不变，表持有者查询继续从 `results` 读取。元数据异常但授权记录仍一致时，仍可精简重复记录，`verdict=partial` 和异常清单保留。
- 权限审计 MCP 回传使用 8 MiB UTF-8 完整 JSON-RPC 帧上限，为宿主 10 MiB stdio 读取缓冲区保留余量。HTTP/Unix socket 审计响应也设同等字节上限。超限返回 `access_inspection_result_limit_exceeded`，带服务端有效 `audit_id`（有记录时），保留连接供缩小目标范围后继续调用。新服务通过固定审计编号响应头让插件即使提前停止读取也能关联审计记录。服务与插件应配套升级，回滚时配套恢复原版本。
- 新查询工具需同步更新服务、插件和管理员审核的宿主声明。通用对象式声明下，未登记工具默认拒绝。仍使用旧版宿主的部署应核对现有兼容目录；缺少权限元数据工具时由宿主维护方审查 [权限元数据工具补丁](patches/botmux-ck-permission-metadata.patch)，先执行 `git apply --check` 并测试，再加载。

### 可选：配置权限映射直返

仅管理员明确批准的账号映射类字段可配置到本机私有文件。参考纯合成的
[JSON 示例](../examples/permission-mapping.example.json)，通过私有 env 设置
`DATA_MCP_PERMISSION_MAPPING_FILE='<ABSOLUTE_PRIVATE_JSON_PATH>'`。真实库表、列名及配置文件只存于目标机器，文件属主须为服务运行用户、权限精确为 0600、普通单链接文件。示例不可作为实际授权清单直接安装。

每个 `tables` 条目需包含完整 `table`（`database.table`）、`key_column`、`return_columns` 和布尔值 `latest_partition`。标识符只接受 ASCII 字母、数字与下划线且首字符非数字，库表名需完全匹配配置。`max_keys` 可省略（默认 200），允许 1–200 个字面量，每个输入项计入上限。`latest_partition=true` 必须填写 `partition_column`，为 false 时省略该列。文件最多 64 KiB，可配置最多 64 张表，每表最多 32 个返回列。重复标识、保留系统库、未知字段或非法类型、权限和文件格式会拒绝整个映射配置。服务每次映射调用重新读取配置；管理员以原子替换更新 JSON，路径变更需重载服务设置。未配置、文件缺失或无效时映射直返关闭，既有系统权限元数据查询仍可用。

调用方按已确认的私有配置生成单表 SELECT，仅投影明确允许的列，并使用一个 `WHERE <KEY_COLUMN> IN (<LITERALS>)` 精确条件。不得添加额外条件、子查询、别名、聚合、连接或排序。先校验原 SQL，再使用相同 SQL 和计划 ID 调用权限元数据工具。服务端确认白名单、构造执行 SQL；如果启用最新分区，服务添加同表 `partition_column = (SELECT max(partition_column) FROM database.table)`，并使用当前调用人的数据库凭证对实际执行 SQL 执行现有只读、列权限与资源检查。若最新分区无匹配键，返回空行，不能回退到旧分区。服务核对响应列与本次允许的投影完全一致才发出 `permission_metadata_kind=configured_mapping` 回执，插件通过专用端点原样返回。映射直返需要服务与插件配套升级，旧服务仍沿用既有权限元数据协议。正常 SQL 执行、单模型及非受保护模式保持原有路径。

审计沿用可信调用身份、查询计划与执行记录，并记录映射表、投影列、键数和最新分区策略；不记录查找键值或业务数据行。请在 TEST 使用真实配置由当前有权限的真人完成验收，再按审批范围升级其它机器。

## 7. 可选：机器人创建多维表格后转交

单/双模型都复用普通飞书接口。差异只在结果由哪个 Agent 读取和加工，不能把业务行或个人凭据交给外层模型。机器人资源通道不需要个人 OAuth；应用权限仍需管理员开通，使用缺失权限错误及对应 CLI/API 契约确定最小 scope，不靠经验列一个全权限清单。

**宿主侧一次准备。** 基础受保护投递已在上游；本资源通道还依赖 `protected-tool-confirmation.ts`、其 client 和 daemon 的受信路由。当前候选把通用补丁保存在 `docs/patches/botmux-protected-tool-confirmation.patch`。图片原位映射需要 `docs/patches/botmux-logical-filenames.patch`。补丁由宿主维护方在正确 Botmux 源码上审查、构建、定向测试后加载，不让各业务智能体自行绕过或临时改生产安装目录。

```sh
# 在目标 Botmux 源码目录，仅先核对补丁适用性
# DATA_MCP_SOURCE 替换为本仓库的绝对路径
git apply --check <DATA_MCP_SOURCE>/docs/patches/botmux-protected-tool-confirmation.patch
git apply --check <DATA_MCP_SOURCE>/docs/patches/botmux-logical-filenames.patch
```

**插件侧构建私有组件。** 在 Data MCP 插件源码目录执行；不读取真实凭据。Go 1.23+，构建目标与实际机器一致，Apple Silicon 为 darwin/arm64，Intel Mac 为 darwin/amd64，Linux 按实际架构选择。

```sh
node scripts/build-user-library.mjs <MAINTAINABLE_BOTMUX_SOURCE_ROOT>
node scripts/build-native-guard.mjs <ABSOLUTE_GO_BINARY> darwin arm64
```

授权库依赖上面的宿主确认 client，主线尚无该模块时不能假装构建成功。读取 `build/user-library/build-receipt.json` 和 `build/native-guard/<os>-<arch>/build-receipt.json`，按收据把内容寻址的 `.mjs` 库和 guard 可执行文件安装到该插件的私有目录；库 400、guard 500，保留构建来源、哈希与回退副本。不把库、机器人配置和凭据暴露给模型。

**私有配置字段。** `DATA_MCP_PRIVATE_LARK_CONFIG` 是宿主配置的 JSON 字符串，放在宿主控制的目标 Bot 插件环境，或现有受支持的 host-only 私有描述符中；不要放到用户问题、模型参数、公共 env 示例的真实值或 Git。示例只列结构，所有占位符必须由部署方替换：

```json
{
  "version": 1,
  "authSource": "botmux-user",
  "resourceIdentity": "bot",
  "libraryFile": "botmux-user-library-<SHA256>.mjs",
  "librarySha256": "<SHA256>",
  "registryPath": "<ABSOLUTE_ACTUAL_BOTS_JSON>",
  "cliBinary": "<ABSOLUTE_OFFICIAL_LARK_CLI>",
  "guardedCliFile": "lark-guard-darwin-arm64",
  "guardedCliSha256": "<GUARD_SHA256>",
  "allowedAppIds": ["<THIS_BOT_APP_ID>"],
  "brand": "feishu"
}
```

`authSource=botmux-user` 是现有宿主解析器的配置名称，不表示使用用户 token；真正资源身份由 `resourceIdentity=bot` 决定。当前受控 CLI 基于官方 Lark CLI 1.0.69 构建；不能任意换版本后仍沿用旧哈希/契约。allowedAppIds 只包含实际获准 Bot；不复制其它应用的 open_id。接收人由当轮可信真人身份提供，不能在配置中硬编码某个人。

**日常业务顺序。** 真人明确要求写多维表格时，内网 Agent 使用机器人创建 Base/表/字段、分批写入并检查实际 ACK，再按普通 Drive 转交接口转给当前真人；`type=bitable`，接收人 `member_type/member_id` 按官方契约放在 data，保留 `remove_old_owner=false`、`old_owner_perm=edit`、`stay_put=false`。成功后核对 owner/bot edit 与实际链接。不能把默认表删除当作普通建表清理；需要危险动作时走既有确认规则。ACK 未知则停止核实，不重复创建、写入或转交，不清 journal。

## 8. 生效与验收

维护方完成安装后，先核对源码提交、构建文件哈希、私有库/guard 哈希、实际插件安装目录与目标进程代次。Python 服务 online、配置值或进程存活都不能替代真实链路验收。

在本人发起的全新正确身份回合检查 `data_mcp_identity_probe`：必须 `source=gateway_meta`、`senderType=user`、当前 app/session、`pluginId=data-mcp`、`modelMode=dual`。资源场景再确认 `privateToolChannelReady=true` 和 `privateResourceIdentity=bot`；不满足就停在配置/入口诊断，不能伪造身份或静默切 single。

之后按真人授权做一次小范围真实只读业务，确认首轮只查一次、续办不查库、宿主实际 delivered；编排模型只收安全状态，无业务正文/行/文件。区分加工 completed、完整性/budget、资源 ACK、传输 delivered 和用户内容验收，不能互相替代。图表点位悬停须用户在客户端实际确认。Excel 数值、系列或嵌入同图检查在保护边界内完成，不由外层回读文件。

需要交互图时复用受支持的 Markdown Vega-Lite 子集转 VChart；单位清楚、系列可辨，客户端默认 Tooltip 供点位查值。不同时重复同组 PNG 和原生图，除非用户要求。PNG、同图嵌 Excel、可编辑原生图等按用户本次要求选择，不固定业务指标、图数或模板。

## 9. 更新、状态与回退

更新前保留私有 env、目标 Bot 配置、库/guard、已安装插件与宿主版本，不备份业务结果到 Git。拉取明确提交，重建 Python 包及插件，copied install，必要时按新源码重建私有组件并同步哈希。模型配置被进程缓存，修改 env 后需恢复受影响进程；仅模型配置变化不要求重启所有数据服务。更新共享宿主时按真实影响范围安排维护。

`get_query_delivery_status_for_user` 和宿主状态仅供安全核对；pending/unknown 不能当重发许可。同一可信 turn 的同类续办预留冲突返回 `rate_limited`，新提示含 `reason=followup_output_already_reserved`、`task_accepted=false`；只表示该次未启动，不说明前次结果，不承诺等几秒可重试，不改类别/turn 绕过。

回退使用原安装、配置和私有组件的匹配副本；不要清旧未知操作。只恢复已确认需要且可以恢复的步骤。异常时报告固定错误码、阶段、版本/绑定及资源状态，不回传原始模型输出、URL/body、token 或业务金额。

## 10. 可核验的上游依据

- Botmux Gateway：`src/core/plugins/mcp/gateway.ts`，receipt-only 能力注入、私有信封消费和整包替换。
- Botmux `src/services/protected-result-delivery.ts`：受保护投递、darwin/linux 档位条件、持久 pending/unknown。
- Botmux `src/services/protected-result-store.ts` 与 `test/protected-result-reads.test.ts`：受保护资源登记、历史/引用/下载边界。
- Data MCP `src/mcp/server.js`、`src/result-agent/native-cli.js`、`src/mcp/private-lark-tools.js`、`src/private-tools/user-credential.js`：模式、内网执行、私有通道与机器人身份。

上游代码存在不等于任意已安装版本都包含该代码；部署时核对具体提交/构建及真实 Gateway 能力。外层 Claude Code 的完整业务验收与本机 Codex 路径的验收分开记录。

旧部署的名称及配置兼容规则见 [名称迁移](naming-compatibility.md)。

### 查询所有已配置节点

查询校验和查询执行可用 `all_nodes: true` 指定同一节点范围。服务仅对
`tchouse-c` 下显式查询 `system.*` 的 SELECT 启用此模式，并继续执行现有
只读、权限和系统表规则。校验签发的计划绑定此选项，范围变化须重新校验。

执行时复用 `DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES` 的拓扑，并在每个直连节点上
使用本人的数据库账号。每个节点独立应用 LIMIT、排序和聚合，然后直接拼接。
`source_nodes` 列出本次验证并执行的节点，`source_node_column` 指明逐行来源列，
默认使用 `_source_node`，如遇同名列会加数字后缀。任一节点不可达、响应身份
无法验证、列定义不一致或合并结果超限时，整次查询失败。节点直连端点需保留各自
唯一的 `X-ClickHouse-Server-Display-Name` 响应头。普通查询若有该响应头，
通过 `responding_node` 返回其显示名。

按表审计通过 `table_presence` 返回每张表在各个已检查节点上的状态和可见引擎。
`missing` 表示已验证缺失，`unknown` 表示当前身份无法验证表的存在性，
对应的审计判定为 `inconclusive`。HTTP 客户端通过查询参数
`include_table_presence=true` 请求新增字段。服务端对未请求该字段的客户端保留原响应形状。

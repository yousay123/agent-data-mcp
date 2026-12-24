# Amber → Data MCP 受信调用

Amber is an optional extension. Install with `pip install 'agent-data-mcp[amber]'` when this integration is required. It uses shared core dependencies. The main API and stdio services never load its modules or expose its routes, and its own launcher requires `DATA_MCP_AMBER_ENABLED=true`. Its [configuration example](../../examples/amber.env.example) can be added to that service’s private configuration.

## 范围

查询入口为 `POST /amber/query`，请求体固定为：

```json
{"sql":"SELECT ...","datasource":"tchouse-c"}
```

请求体不接受 `sub`、union_id、open_id、app_id、chat、run 等身份字段。用户身份
只取自 `Authorization: Amber <JWS>` 中经过固定公钥验证的 `sub`。入口只执行现有
Data MCP 的只读 SQL guard、本人账号解析、权限探测和查询链路；不开放导出、权限
审计、元数据刷新和内部 `/agent/*` 接口。

## 进程与信任边界

- `agent-data-amber-api` 是独立进程，只绑定 `127.0.0.1`，只挂载
  `/health`、`/amber/query` 和默认关闭的 `/amber/table-access`。
- 原 Data MCP API 继续使用私有 Unix Socket；不得把内部 token 交给 Amber，也不得
  让 Amber 脚本访问 `/agent/*`。
- Amber 公钥必须由部署方离线导出，通过受控部署记录交付并按 `kid` 核对。Data MCP
  只读配置文件中的固定 JWKS；未知 `kid` 直接拒绝，运行时不访问 Amber 的 7341
  端口或其它公钥地址。
- 当前若 Amber 与其它 bot 同属一个 OS 用户，则凭证只能证明“来自该主机上的该
  用户”，不能证明“来自 Amber 进程”。正式登记服务前必须由负责人明确接受这一
  风险；生产环境应使用独立服务用户或等价的进程身份/密钥隔离。

## JWS 契约

只接受 `alg=EdDSA`、`typ=JWT`、JWKS 中已固定的 `kid`，并校验以下 claim：

| claim | 约束 |
| --- | --- |
| `iss` | 与 `DATA_MCP_AMBER_ISSUER` 一致，默认 `amber` |
| `aud` | 与 `DATA_MCP_AMBER_AUDIENCE` 一致，默认 `data-mcp` |
| `sub` | Amber 当前真实用户的 `union_id`，必须以 `on_` 开头 |
| `cmd` / `rev` / `run` / `chat` | 必填审计字段；`chat` 不参与权限判断 |
| `channel` | `bot`、`web`、`agent`、`schedule`，可带 `.trial` |
| `iat` / `exp` | 短时凭证；默认最大寿命 300 秒，时钟偏差默认 30 秒 |
| `jti` | 每张凭证独立；Data MCP 持久化后仅允许消费一次 |
| `call_index` / `call_count` | 严格整数，`call_count ≥ 1`，`1 ≤ call_index ≤ call_count`；调用预算由 Amber 审核并签发，Data MCP 不另设次数上限 |
| `requires` | 可选的已签名字符串数组，最多 100 项、每项最多 200 字符；声明表名使用区分大小写的 `库名.表名` |

### 应用表声明

- 老凭证没有 `requires` 字段时保持已有校验和执行行为。
- `requires: []` 表示不允许访问任何业务表；非空数组示例为 `["synthetic_db.orders", "synthetic_db.shops"]`。表名两段均使用字母、数字、下划线或 `$`，不带 SQL 引号或通配符。
- 仅校验经过签名的声明，请求体不能覆盖它。错误的 claim 类型或超出长度上限返回 HTTP 401；非法表名格式返回 HTTP 200，`status=validation_error`、`issues[].code=invalid_declared_table`。
- 声明校验适用于 ClickHouse；带声明的其他数据源请求拒绝。未写库名的表按当前查询凭证的连接库补齐，名称比较区分大小写。CTE 作用域、IN 表引用和静态字典/Join 表查找均参与检查。字典名须显式带库名，无法确定的来源（例如动态字典名、未知表函数、IN 右侧的表函数、参数化视图和无法确认的命名参数调用）拒绝。IN 右侧普通标量函数及可见 WITH 常量别名按值处理。表函数名称清单按支持的 ClickHouse 版本维护，升级引擎时须核对 `system.table_functions`。
- `system`、`information_schema`（含 `INFORMATION_SCHEMA`）及纯数字生成表函数免声明，原有 SQL guard、账号和引擎权限检查继续执行。视图及字典按 SQL 引用的逻辑名核对，底层权限由引擎执行。
- 数据库预检之前及结果查询执行之前均核对声明，遗漏的表或无法确定的来源返回 HTTP 200、`status=validation_error`、`issues[].code=undeclared_table`。错误会列出所有已识别的未声明表，提示补齐应用声明；拒绝同样写入 Amber 审计表。

Data MCP 不要求 token 按序消费，也不要求全部用完；每张 token 各自最多使用一次。
同一请求中先持久化消费 `jti` 和审计记录，再执行 validate→run。SQL 原文在两步间
必须逐字一致，query plan 同时绑定 `sub`、`run` 对应的 session 和部署侧固定的
`trust_domain`。

渠道策略：`schedule` / `schedule.trial` 使用 `sender_type=bot` 和独立的
`schedule_creator + task_id` 来源，不伪装成在场真人，并按用户每分钟的新 run 数限流；同一
run 的多张调用凭证只计一次。所有
`.trial` 渠道把 SQL 输出上限收紧到 `DATA_MCP_AMBER_TRIAL_MAX_ROWS`。默认定时上限
为每用户每分钟 10 次，试运行输出上限为 20 行。

审计检索不要只按 `caller_source=amber`：定时执行的 caller_source 必须是
`schedule_creator`。统一检索 Amber 调用应使用 `trust_domain` 加非空
`amber_channel`，再按 `amber_channel` 区分交互、试运行和定时。

## 持久化与审计

`DATA_MCP_AMBER_STATE_DB` 同时保存防重放状态与 Amber SQL 审计。目录启动时收紧为
0700，数据库文件为 0600。普通结构化日志只记录 SQL hash、命令/版本/run、调用序号
和 `jti` 的 hash 引用，不记录 token、真实 `jti` 或 SQL 原文。

实际执行的完整 SQL 使用 AES-256-GCM 加密后写入受限审计表。密钥由
`DATA_MCP_AMBER_AUDIT_KEY_FILE` 指定，文件必须已经存在、是普通文件且权限不宽于
0600；文件内容只接受 32 个随机字节的 URL-safe Base64 编码，不接受原始文本、
hex 或二进制。密钥不能提交到 Git，也不能
放进 Amber 脚本、模型上下文或普通日志。密钥轮换和审计解密访问须通过部署/安全
流程另行留痕。

## Amber 审批的表权限核对

`POST /amber/table-access` 位于同一回环进程。配置不同于查数入口的
`DATA_MCP_AMBER_ACCESS_AUDIENCE` 才启用。Amber 服务端用同一固定公钥链路签发此
受众的独立短期凭证，`channel` 必须为 `schedule`，`sub` 必须位于私有
`DATA_MCP_ACCESS_AUDIT_ALLOWED_UNION_IDS`。应用查数凭证与审批核对凭证不可混用。
每个请求消耗一个调度额度，重复的 JTI 会被拒绝。

请求只接受两组非空数组，每组最多 50 项。按大小写精确匹配 `库名.表名`。
合成请求示例：

```json
{"people":["on_sample_approver"],"tables":["demo.orders"]}
```

响应为 `status`、`scope=configured_cluster`、`amber_audit_id` 和以 union_id
为键的 `people`。可解析账号时，该人的结果含 `account` 和以表名为键的
`tables`。每张表返回 `access` 和 `missing`，空列表用于 `granted` 和 `unknown`。
`missing` 仅表示节点一致确认的整表 SELECT 权限缺失，可包含 Distributed 表的底层表。
默认角色的继承链、直接授权、回收和部分列均参与判断。未找到表、解析不了
Distributed 目标、节点权限不同或检查失败时返回 `unknown`。该结论是授权元数据核对，
实际执行仍使用对应用户权限，行策略等执行约束独立生效。

人员用查询入口同一份 TChouse-D 参数化映射实时解析，权限查询使用签名调用人自己的
ClickHouse 账号。映射无记录为 `no_account`，匹配到两行及以上为
`ambiguous_account`；映射后端或配置不可用为 `account_lookup_unavailable`。
部署前核对映射 SQL 会返回全部匹配行，不能用 `LIMIT 1`、分页或聚合藏掉歧义；
带行数或偏移限制的模板无法用于审批核对。普通查数保持现有查找行为。
查询范围限于权限和表结构元数据。响应与审计均不保存查询凭证或密码。

`DATA_MCP_ACCESS_AUDIT_CLUSTER_NODES` 必须列出完整目标集群，使用真实单节点 HTTP(S)
入口。两台节点都要通过原有主机、拓扑、调用人身份、版本、元数据结构和可见性核对。
未配置、缺节点、切错节点或权限元数据不可见时都无法给出集群结论。详见
[权限元数据部署说明](../dual-model-deployment.md)。
查询请求的人和表用原有审计密钥加密保存在独立的 `amber_table_access_audit` 表，
以 `amber_audit_id` 对应拒绝、结果不确定或成功记录。审批只将 `granted`
视为表权限已开通。

## 配置与启动

```bash
export DATA_MCP_AMBER_ENABLED=true
export DATA_MCP_AMBER_JWKS_FILE=/restricted/amber-jwks.json
export DATA_MCP_AMBER_STATE_DB=/restricted/data-mcp/amber-state.db
export DATA_MCP_AMBER_AUDIT_KEY_FILE=/restricted/data-mcp/amber-audit.key
export DATA_MCP_AMBER_TRUST_DOMAIN=host-a:service-user
export DATA_MCP_AMBER_REPLAY_GRACE_SECONDS=120
export DATA_MCP_AMBER_TRIAL_MAX_ROWS=20
export DATA_MCP_AMBER_SCHEDULE_MAX_RUNS_PER_MINUTE=10
agent-data-amber-api
```

进程在绑定端口前校验固定公钥、审计密钥和状态库；任何一项缺失或权限不安全都
启动失败。防重放保留时长必须至少比验签时钟偏差多 60 秒，避免过期边界上的
跨秒竞态。不要把真实内部路径、密钥、数据库凭证或 token 写回仓库。

## 验收

- Amber 停止且 7341 被其它进程占用时，伪造公钥/凭证仍被拒绝。
- 同次执行签发的 N 张凭证各自只能成功一次；重复使用任意 `jti` 返回 409。
- 缺失/伪造身份、未知 `kid`、错误签名、错误 `iss/aud`、过期/超长凭证均拒绝。
- 请求体夹带任何身份字段返回 422，且不会消费 token。
- 非只读 SQL 仍由现有 guard 拒绝；校验失败后 token 也不能再次使用。
- 审计表能按 `audit_id` 关联完整加密 SQL；数据库原始内容和普通日志中看不到 SQL
  原文。
- 原 BotMux stdio、内部 API、single/compare query plan 全量回归通过。
- 登记真实服务、改线上配置或重启之前，完成审批、风险接受和回滚方案。

# 查询容量与排队

- `QUERY_MAX_CONCURRENCY` 默认 8，CK 与 DLC 各执行器使用其原有槽位。`QUERY_QUEUE_WAIT_SECONDS` 默认 20 秒，0 为不等待。等待者不占执行槽；等不到返回 `query_concurrency_limit`，原计划可按既有暂时失败规则返还名额。执行超时仍按原路径约束，排队会增加总等待时长，不调高数据库执行超时。
- `DATA_MCP_EXPORT_MAX_ROWS` 默认 1000000，保留多取一行检测、超限拒绝和源版本校验，不承诺所有导出都可用足行数；文件字节容量、查询响应 64MiB 及权限仍可先拒绝。
- 双模型存储的 `DATA_MCP_RESULT_MAX_BYTES` 默认 32MiB，`DATA_MCP_RESULT_MAX_TOTAL_BYTES` 默认 320MiB，owner 默认 64MiB；均保留配置覆盖。存储仍按既有编码后的持久记录大小计量，原始解码 128MiB 硬容量不改。模型协议与 IPC 容量为 40MiB，以容纳 32MiB 结果与协议开销；大 IPC 输入继续走现有匿名文件传输。压缩后存得下不意味着模型上下文一定容得下。
- 现有内网模型上下文/原生请求超容量时，在未产生外部工具副作用的前提下沿用分块分析；块大小、完整覆盖、原始截止、重试与失败机制不放松。不可切分的单元或失败的块仍明确失败，不把部分分析当完整分析。
- `MAX_SQL_BYTES` 默认 65536；身份、权限、分区过滤、只读 SQL、SETTINGS 与系统表规则不变。
- Amber `.trial` 返回 `preview_only`、`preview_max_rows` 与「仅预览前 N 行，不代表全量」提示；正式运行不加预览标记。

单模型 256KiB 输出容量不改。现有部署写死的配置不会被新默认值覆盖；`QUERY_TIMEOUT_SECONDS` 和各环境 `MAX_ROWS=1000` 的调整须在部署时另行批准。本改动不部署、不重启。

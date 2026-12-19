# SQL 函数保留与表函数边界

SQL 校验、结果上下文、查询方案的词法比对及权限巡检共用结构解析入口。普通函数调用保留数据源原生名称和参数，不先翻译为通用函数再生成 SQL；CAST、子查询、窗口、JOIN、LIMIT 等仍由原方言解析。标准化允许空白和等价语法变化，不承诺字节不变。权限探针与执行使用经过校验的标准化 SQL，不绕开现有身份、权限和只读检查。

ClickHouse FROM/JOIN 只放行无库/目录前缀的数字生成表函数：numbers、numbers_mt、zeros、zeros_mt、generateSeries、generate_series。其他表函数仍拒绝，包括 remote、url、s3、mysql、file。生成器参数中的子查询和 JOIN 的物理表继续提取、检查并按当前用户执行探针，不因外层是数字生成器而跳过。

ClickHouse 完整错误体的末尾含合法引擎错误名时，先识别权限类和资源类，其他名字统一归为 sql_error，保留已有服务端脱敏诊断。没有符合格式的错误名或错误体不完整时继续使用现有连接/数据源错误分类；没有放宽错误体读取和脱敏边界。

本改动不放开 SETTINGS，不调整 SQL 长度、查询行数、资源限制或配置，也不新增协商机制。旧 SQL 分类名清单删除；权限/资源类别保留现有规则。

数字生成器参考：[numbers](https://clickhouse.com/docs/reference/functions/table-functions/numbers)、[zeros](https://clickhouse.com/docs/reference/functions/table-functions/zeros)、[generate_series](https://clickhouse.com/docs/reference/functions/table-functions/generate_series)。这里只使用其生成数字的能力，不扩展到外部数据源表函数。

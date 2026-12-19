# 可选的结果分析辅助库

`dm_analysis` 随插件作为只读 Python 资产发布，只加入结果 Agent 子进程的 `PYTHONPATH`。不修改共享 venv、外层模型环境、身份或 SQL 服务。模块不承担授权、结果验收或能力清单；不用它也能完成任务。模板中没有调用顺序、固定章节、固定指标数量或必须使用的分析方法。

## 用法与数值语义

```python
from dm_analysis import summarize, chart, render_reply, check

summary = summarize(rows, measures=['amount'], group_by=['channel'])
# 只有明确需要时才开启占比、环比、日历比较、Top N：
summary = summarize(rows, measures=['amount'], date_col='day',
                    group_by=['channel'], shares=True, changes=True,
                    calendar=True, top_n=5, rank_by='amount')
```

- 不自动选指标；Top N 必须同时指定排序指标，不默认合并「其他」。真实名为「其他」的分组和合并桶用 `is_other` 区分。
- 日期只接受 ISO 自然日或 Python `date`，不推断时区、不补零日期。环比遇到缺日或零基数不伪造百分比。weekday/weekend 只是周一至周五/周末，不是地区节假日工作日历。
- 金额保留 `Decimal`。整数、Decimal、十进制字符串和浮点的 round-trip 十进制表示可混用；浮点参与时给提示，不能恢复源端已经损失的精度。合计精度按输入规模扩展；派生百分比显示为四位小数。辅助库无法处理的超大数值容量会跳过该指标，其他指标继续。
- 一个指标存在缺值、全空或非数值时跳过整个指标，不把少算的子集合计冒充完整结果。`skipped` 留在内网，模型可用普通代码补算。
- 不默认限制分组数。调用者主动给 `max_groups` 后超限，只跳过分组分析，保留完整合计。
- `chart` 只是 matplotlib 折线/分组柱状图的便利封装，其他图形仍由模型自由用普通库实现。它不证明图形正确，现有源数据/单位/最终图片检查仍保留。
- `render_reply` 仅返回可改写的 Markdown；标题、表格、口径、方法和结论由调用者决定。只有调用者明确指定 evidence 标签时才显示实测/推算，不猜测来源或下业务结论。
- `check` 只返回 warnings，检查调用者明确指定的合计、占比和行数。它不推断业务上的行数/订单数关系，不改写数据、不阻断交付。

例如模块 import 不可用、日期需要自定义时区、需要同比/漏斗/分布/异常交易识别，都可以直接写普通 Python。不能因为辅助库覆盖不到就拒绝用户，也不能把问题硬套进现成函数。

## 分类计数与后续迭代

每次函数调用只向任务内审计文件追加固定枚举事件。宿主在启动前持有文件句柄，结束时有界读取并二次白名单过滤；不跟随模型替换的路径，未知键、自由文本、列名、SQL、数字结果均不会写入共享审计。失败或缺失的计数不影响分析和交付。字段为 `analysis_helper_usage`：

- functions：summarize/chart/render_reply/check 的调用次数。
- skipped：固定原因码的出现次数，不能直接当成用户需求频率。
- customSelfReported：change/comparison/distribution/ranking/funnel/forecast/other。模型可选调用 `record_custom` 自报，可能漏报，不是完整覆盖率。
- status：available/partial/unavailable。它只描述计数可用性，不是任务成功、分析质量或能力证明。

先手动按类别汇总需要扩展的场景。用合成数据复现、代码 PR、复核、TEST 对比和用户确认后再发布；结果 Agent 运行时不会修改共享模块。本次不创建定时任务，不自动生成或上线函数。

## 验证与 TEST 验收

本地纯计算、隔离、未知/超长审计输入、路径替换、import 失败后普通代码交付均需通过。SQL 精度参考使用同样十进制转换策略的独立 SQL DECIMAL 聚合；不是声称复现所有数据库 Float64 聚合方式。

部署确认之后，在同一模型、思考开关、Python 环境和时间窗口下对照模块前后：

1. 同一条「按渠道拆分」，保留原 SQL 粒度/过滤/币种，比较轮数、耗时、计算和图文质量。
2. 一条辅助库不适配的问题，验证模型用普通代码补齐，用户仍拿到结果。
3. 「哪些商户最近交易突然下降」：确认模型按问题做变化/异常识别，不硬套汇总模板。
4. 「金额分布有没有异常大单」：确认能用适合的分布或异常分析和图形，不因只提供折线/柱状封装而受限。
5. 「解释这个指标的口径」：确认能直接解释，口径不明确时只澄清缺失信息，不为调用辅助库而查数或画图。

除效率外检查是否答偏、口径是否一致、是否夸大能力。若发现硬套模板，调整或删除引导，而不是增加固定分析步骤。未完成实机对照前不承诺提速幅度。


## 时间汇总与同一份结果输出

现有 `summarize` 增加 `period='hour'/'day'/'week'/'month'`，配合 `date_col`，自动补齐观测范围内的空桶；可显式给 `start`/`end` 扩大范围，边界按桶包含。带时区的时间归一到 UTC，未带时区按原日历解释，不推断业务时区。周从周一开始。`period=None` 保持原有只统计已观测日期的行为。

`changes=True` 返回相邻桶的 difference/change_pct/status；`year_over_year=True` 返回同日历日期/小时/月的同期比较，周按 52 周对齐星期。闰日没有上年对应日时为 `missing_baseline`。独立 `compare(current, previous)` 复用同一计算：零基期返回 `change_pct=None,status='zero_baseline'`，差额仍可用。小数使用 Decimal；百分比数值已经乘过 100，展示时只附 `%`。

分组合计、占比及 Top N 沿用现有 `summarize(group_by=..., shares=True, top_n=..., rank_by=...)`；并列按分组名称排序，尾部仍保留独立的 is_other 汇总桶。

以下是独立合成数据示例。计算只做一次，之后用同一份行数据生成正文表格、Excel 和原生图；不调用数据服务或宿主：

```python
import dm_analysis as dm
summary = dm.summarize([{'day':'2034-03-01','a':7,'b':11},
                        {'day':'2034-03-03','a':13,'b':17}],
                       ['a','b'], date_col='day', period='day', changes=True)
rows = [{'day': item['date'], **item['totals']} for item in summary['periods']]
figure = dm.chart(rows, 'day', ['a','b'], format='vega-lite', kind='line')
text = dm.render_reply(rows=rows, excel_path='outputs/summary.xlsx', chart_spec=figure)
checks = dm.check(rows, totals=summary['totals'])
```

原生图采用长表，由 color 区分指标，使用单一 mark。输出原生图时，把完整的 `figure` 传给 `render_reply(chart_spec=figure)`。手工写 Markdown 时，把 `figure['spec_json']` 原样放进语言标记为 `vega-lite` 的围栏代码块，宿主才会按原生图渲染。两种方式都可保留原始 Decimal 精度和尾随零。`figure['spec']` 可编辑或直接用 `json.dumps` 序列化，图表值使用 Python 的 `int` 或 `float`。如果编辑了 `figure['spec']`，`render_reply` 会按编辑后的规格生成 Markdown。已有的 image 路径继续适用。需要写工作簿时传入 `excel_path`，结果环境需安装 openpyxl。

评测每次记录 `helperCallCount`：既有审计内各函数 use 事件之和，包含 helper 内部实际调用；并不是脚本次数或不可伪造的使用证明。只有 available 才计完整次数，partial/unavailable 为 null。汇总显示已观测调用次数和未知次数；旧 checkpoint 缺此字段时不补造数字，离线重评分保留原观测。


工具说明放在任务正文开头，先列题型与函数的对应关系和最短例子；先判断现有工具能否覆盖，适用部分优先复用，未覆盖或不适用的部分仍可自由写普通 Python，不强制使用或规定调用顺序。

Excel 导入使用内置 MIME 类型，不读取任务外的宿主 MIME 配置，随后恢复原配置路径列表；无需扩大沙盒权限。

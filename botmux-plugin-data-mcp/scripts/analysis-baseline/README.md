# 结果分析标准题与基线

本目录只做离线评测，不修改 dm_analysis，也不调用数据服务、宿主投递或飞书。题库 20 题，每题 3 次，严格顺序 await。使用与 MCP 服务共用的 `runResultAgent`：相同问题拼接、隔离 worker、CLI 指令、容量读取、数字核对和 seal；不另写一套分析提示。不把标准答案送给模型。

## 合成依据与覆盖

所有日期从 UTC `2032-01-05` 构造，所有数值来自独立的整数序列或固定抽象分组：

- 小时：`110 + 23*i`，显式缺小时，补零和峰值。
- 日：`120 + 17*i`；周：连续 28 天、每周每日 `100 + 10*weekIndex`。
- 分组：抽象组甲/乙/丙的数量 `150/250/400`，总量和占比由普通 JS 算术复算。
- 环比、同比：独立整数对，覆盖增加、下降和零基期。
- Top N：`100 + 31*i` 和独立并列值；多指标含金额与平均值。
- 明细：`R001...R036`，金额分 `1000 + 37*i`，覆盖原始明细和分组汇总工作簿。
- 两题明确要求图表，一题空输入、一题零基期边界。

`node scripts/evaluate-analysis-baseline.mjs --list` 列出全部问题和标准答案。标准答案不调用 dm_analysis；本地测试另用独立算式核对关键参考值。没有真实查询、SQL、商户、渠道或业务记录来源。

## 使用 TEST 的有效配置

在 TEST 本机的隔离源码 checkout 运行。该 checkout 包含本 PR 的共享入口；分析运行时代码与其 main 基线相同，工具包没有改动。不要为基线回退线上版本；如果 TEST 在此后升级了分析运行时，先同步同版本源码再开始新一轮，并记录真实安装 SHA。

配置文件使用 TEST 原有私有宿主 env，不要复制或上传密钥。`--app-id` 是 TEST 应用 ID，仅用于复用现有 signed-app profile 的配置选择，评测不注入用户身份或授权。宿主 env 中配置了 profile 时使用同一解析器与同一白名单；没有 profile 时使用宿主配置。运行前由操作者确认与 TEST 进程的额外配置一致。模型配置摘要不记录 endpoint、key、配置文件路径。

在低峰窗口，先在当前终端设置好已有的 `TEST_ENV_FILE`、`TEST_APP_ID`、`TEST_PLUGIN_SHA`、`BOTMUX_FENCE_SCRIPT`（宿主仓库的 scripts/fenced-run.ts），进入本 PR 的 `botmux-plugin-data-mcp` 目录，然后执行：

```sh
bun "$BOTMUX_FENCE_SCRIPT" -- node scripts/evaluate-analysis-baseline.mjs \
  --env-file "$TEST_ENV_FILE" --app-id "$TEST_APP_ID" \
  --agent-revision "$TEST_PLUGIN_SHA" \
  --output "$HOME/.cache/data-mcp-analysis-baseline" --run-label before
```

只读取私有配置，所有写入局限在指定本地目录。目录须为 700，报告 600；不写宿主的 pluginHome、索引、消息或审计。没有宿主工具回调，动态外部工具不提供。标准原始输入、临时脚本和临时 Excel 留在目录内的 scratch，正常结束清理 scratch。每次尝试交给评分器的完整正文（数字核对后的 markdown）和读取的 Excel 单元格，另存到本轮目录的 outputs/，目录 700、每个 JSON 文件 600；不截断正文。它不是 CLI 原始事件流或核对前草稿。分析入口失败且没有返回正文时，文件标 available: false，不伪造原文。正文不进入 checkpoint、汇总、stdout 或群消息；只在 TEST 本机抽查，不上传。进程中断留下的 scratch 在续跑时清理，已保存的 outputs 不删除。落盘先于完成 checkpoint；落盘失败中止评测，不把该次记成完成。文件名含随机编号，即使输出已保存但 checkpoint 尚未写入，续跑也保留旧文件并另存新一次输出。

脚本打印每次尝试的指标，最后打印汇总。`checkpoint.json` 是原子替换的已完成指标；`summary.json` 和 `summary.md` 是汇总。目录名 `baseline-*` 由脚本创建，可在 output 下查看。Ctrl-C 可以中断；当前未完成的一次不算完成，续跑会重做它：

```sh
bun "$BOTMUX_FENCE_SCRIPT" -- node scripts/evaluate-analysis-baseline.mjs \
  --env-file "$TEST_ENV_FILE" --app-id "$TEST_APP_ID" \
  --agent-revision "$TEST_PLUGIN_SHA" \
  --resume "$HOME/.cache/data-mcp-analysis-baseline/baseline-实际目录名"
```

同一轮目录用文件锁保证独占，暂停中的进程仍持锁；第二进程会在清理 scratch 前拒绝进入。退出或崩溃自动释放锁，锁文件本身不删除。题库、运行时代码、记录的安装 SHA 或模型配置摘要变化时，不能混入旧轮次；另开新 output 轮次。失败也计为一次完成尝试，不因答案错误额外采样。CLI 内部及既有结果代理重试仍照线上配置执行，计入同一次尝试和总耗时。

## 指标含义

- `succeeded`：分析入口返回成功，不代表答案正确。
- `elapsedMs`：该尝试的墙钟总耗时，含既有重试。
- `modelRounds`：现有 audit 的 `modelAttemptCount`，实际推理 HTTP 请求数，不是聊天 UI 中的轮次数。
- `scriptRuns`：现有 audit 的 `nativeCommandCount`，命令执行数；一个命令可启动多个脚本，所以它是脚本执行的现有观测口径。
- `omittedNumbers`：数字核对的 `numericOmittedCount`。
- `helperCallCount`：可观测的工具函数调用次数，包含工具内部调用；partial/unavailable 为 null。汇总分别列已知次数与次数未知的尝试数。旧输出没有此字段时不估算，重新评分不重新采样。
- `helperUsed`：现有 helper usage 是否观测到调用。不可观测时是 null，不伪装成没有调用。
- `keyNumbersMatch`：按列头与行标定位表格单元格，支持横表和竖表；正文按标签及指标对应取值。多指标时区分数量、金额、平均金额，不能用相邻列的正确数字抵消错列。支持千分位、小数、全角数字、负号及日期别名；百分比须带百分号，容差默认 0.005。忽略代码块及日期里的数值。它是关键数字自动评分，不证明全部结论正确；未列入的自然语言同义词仍可能需要在本机抽查。题库问题、数据行、参考数值均保持原样，仅补指标与列的对应标签。
- `charts`：仅离线检查 vega-lite JSON、单一图形、通道对象仅含 field/type/title，以及每图不超过 500 个点。还检查请求的一/两张图是否齐全；不调用宿主预览，不声称证明飞书渲染成功。
- `excel`：用已有 Python/openpyxl 读取工作簿，按表头对应列比较所有标准数据行，保留记录重复次数；明细题仍要求原始记录及列顺序。允许标题、文字说明和空行；合计可有可无，出现时必须和数据行复算一致。汇总题允许调换列顺序，但错误数字、错列、缺失/多余/重复数据行及错误合计均不通过。
- `passed`：关键数字、所需工作簿、图表规则和空/零基期边界同时通过。

按题型汇总执行成功率、综合通过率、总耗时中位数/P90（nearest rank，失败尝试也计入）。均值只使用已观测指标，同时报告 unknownMetrics，缺审计不按 0 处理。模型配置摘要、服务返回模型名（可观测时）和评测代码版本随汇总保存；汇总不含模型原文，完整评分输入只留在本机 outputs/。

基线跑完只回传汇总表。不要上传私有配置、scratch、checkpoint 或模型原文到代码仓库、PR 或群消息。工具包补强和对比实验属于后续 PR，本步骤不做。

评分校准回归：`node scripts/test-analysis-scoring.mjs`。覆盖 20 题；每个关键数字都有正文、横表、竖表的正确和逐值改错对照，另测 Excel 标题/说明/合计、图表与空结果边界。此前汇总通过率包含格式误判，不能解释成模型准确率；更新评分后应新开一轮 60 次，不与旧签名断点混跑。

## 只重新评分已有输出（不调用模型）

评分规则更新后，可以直接读取同一套 20 题已经保存的输出，不必重新采样，也不需要 env、app-id、模型配置或宿主：

```sh
node scripts/rescore-analysis-baseline.mjs --run "$EXISTING_RUN_FOLDER"
```

默认在源轮次下面新建 `rescore-*` 目录；也可以用 `--output "$PRIVATE_REPORT_PARENT"` 指定另一个 700 权限的报告父目录，每次仍创建新的子目录；不允许把报告目标设进源 outputs/（含目录别名）。两个报告文件 `report.json`、`summary.md` 均为 600。原 checkpoint、完整输出和原 summary 不改写；完整正文仍只在原 outputs/，不会复制进报告或 stdout。

重新评分按 checkpoint 中每次尝试的 outputFile 读取对应文件，核对题目编号与重复序号，不扫目录猜对应关系；中断留下的未完成输出不参与。分析失败仍计为失败；成功、原耗时、模型轮次、脚本次数、删数与工具包使用指标原样保留，只重算关键数字、工作簿、图表、边界与 passed。报告保留 sourceSignature、源版本和新的 scorerHash，并记录 previousPassed，便于在本机核对变化。输入/报告失败时可重新执行，会另建目录；不接续模型运行。

应只重评题目、输入及参考数值完全相同的轮次。本次没有改动题库内容。源评测仍在跑时，评分读取的是已原子提交的 checkpoint 快照，只包含当时已完成的尝试；完整基线应在 60 次全部结束后再重评。

格式修正还包括：表头按组别、数量/金额及汇总修饰词识别，歧义列不猜；正文取标签对应的最近数值，保留千分位，不能拿后面的数字抵消错误；记录数支持“共 N 条记录”；零基期允许跨行的不可计算说明，并区分反例和实际给出的环比百分比。时间识别有数字边界，不会把总计后的冒号与日期拼成时刻而吃掉数值。

## 多指标同图独立套件（4 题 × 3 次）

原 `standardCases()` 的 20 题和参考值不改，默认运行仍是 60 次。新增套件必须显式选择 `--suite multi-chart`，只跑 4 题、每题 3 次，顺序执行；不与原 20 题的轮次/断点/对照混合。

| 新题 | 独立合成输入 | 正文参考总计 | 图表检查 |
| --- | --- | --- | --- |
| 双指标折线 | 2033-04-03 起 6 天，注册 `160+13*i`，激活 `140+11*i` | 注册 1155，激活 1005 | 一图、两条线、12 个点 |
| 三指标折线 | 6 天，注册 `170+12*i`，激活 `150+10*i`，复访 `130+8*i` | 1200、1050、900 | 一图、三条线、18 个点 |
| 双指标分组柱 | 抽象组 A–E，提交 `140+17*i`，完成 `115+13*i` | 提交 870，完成 705 | 一图、两系列、10 个点；并排限制单列 |
| 量级差异观察 | 6 天，订单 `220+19*i`，金额 `42000+2300*i` | 不评分 | 记录单图/拆图/未发现正文图形，以及是否检测到量级说明 |

新题直接调用操作者指定宿主的 `convertVegaLiteFence`。`--host-root` 选择实际使用的宿主代码目录：优先 dist 中的 JS，没有 dist 时使用 src 中的 TS；复用本项目已有 esbuild，将模块和依赖打成不可变的内存快照，不拷贝宿主白名单。fingerprint 对应实际加载的快照，用于记录与恢复一致性检查。没有宿主时在调用模型前报配置错误，不能悄悄换成自写校验。

计分的三题按宿主转换后的图形、seriesField、图例及长表逐点检查，每个（日期/分组、指标）只出现一次且值正确；缺系列、缺点、重复点、错值、改名或宿主降级均失败。原生结构是否支持（包括 transform）完全由宿主决定。这里验证的是宿主转换成功，不声称做过真实飞书投递或客户端截图验收。

当前宿主把 color 转成 seriesField，bar 的分类轴仍为单字段，且不设置 stack:false。飞书文档对应的 VChart 1.6 实现默认将可堆叠且有 seriesField 的 bar 堆叠，因此**第 3 题的非并排布局记为 host_bar_side_by_side_unavailable，不据此扣分**；系列、图例、点数/值及正文仍照常检查。核对依据：[宿主转换器](https://github.com/deepcoldy/botmux/blob/01dc36d7439ba1f5c67fcb7969182c06acc1bec2/src/im/lark/vega-lite-chart.ts)、[飞书图表文档](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/card-json-v2-components/content-components/chart)、[VChart 1.6.0 BaseSeries](https://unpkg.com/@visactor/vchart@1.6.0/cjs/series/base/base-series.js)。后续宿主若提供真实分组轴及 stack:false，该限制标记会消失。

观察题的 passed 永远是 null，分析失败也只记执行失败，不进入准确率分母。12 次中只有 9 次计分、3 次观察。summary 明确列计分/观察次数，另记处理方式枚举计数（按正文原生图块及图片引用统计）；只表示检测到说明，不替人判断说明是否合理。完整正文仍按既有规则只保存在本机 600 权限的 outputs/。

在新源码的插件目录，沿用原 TEST 私有配置及实际安装版本：

```sh
bun "$BOTMUX_FENCE_SCRIPT" -- node scripts/evaluate-analysis-baseline.mjs \
  --env-file "$TEST_ENV_FILE" --app-id "$TEST_APP_ID" \
  --agent-revision "$TEST_PLUGIN_SHA" \
  --suite multi-chart --host-root "$HOST_ROOT" \
  --output "$HOME/.cache/data-mcp-analysis-baseline/multi-chart-runs" \
  --run-label multi-chart-before
```

无飞书/宿主投递，也不查询数据库。恢复沿用相同 suite、host-root 及配置加 --resume；套件或宿主快照变更会拒绝接续旧签名。已有新题输出只重评分时使用 `node scripts/rescore-analysis-baseline.mjs --run "$RUN_DIR" --host-root "$HOST_ROOT"`；原 20 题的重评分不需要 host-root。重评分按 checkpoint 的 suite 拒绝混合套件，旧无 suite 的 checkpoint 仍视为原 20 题。

本地集成测试需 `DATA_MCP_BENCHMARK_HOST_ROOT="$HOST_ROOT"`。CI 复用已经固定的宿主提交，只额外检出转换器及 table-style 两个源文件，不升级宿主、不增加依赖。

正负号与零基期反例的回归可用 `node scripts/test-baseline-counterexamples.mjs`。差额评分保留正负号，并验证等式末尾的结果。零基期评分要求说明目标比率不可计算，区分明确否定的数值、假设非零基数的例子、同期合计占比和实际给出的环比。真实断言的环比百分比或无穷值仍判错。题目和参考值沿用原有口径。

评测原文目录的每次结果 JSON 增加 `trace`。它记录本次评测内观测到的原生推理轮次、工具类别、工具包的固定函数名、完成状态及毫秒耗时，不记参数、路径、命令、数据、代码或工具输出。轨迹沿用原文目录的 700 权限及文件的 600 权限。普通结果处理不启用这项采集，checkpoint、stdout 和离线重评分报告只保留计数。原生轮次之外的阶段、被强制终止的进程或缺失的协议事件可能使轨迹标为 partial，无法唯一关联的事件保留空轮次。

失败的脚本事件可带 `errorType`。只有普通 Python 堆栈或编译错误中的固定异常类别可记录，无法识别、被截断或非 Python 的错误标为 `unknown`。识别仅检查已收到的失败输出末段，轨迹与汇总均不保存错误消息、路径、栈、代码或输出。

汇总的「失败或重试的脚本次数」按被观测到的命令型执行统计，已分类为文件读取的动作单列在轨迹中。非零退出或 CLI 报告失败计为失败，同一任务中重复的完全相同命令按重试计，一次同时符合两项只记一次。命令改变后的语义重试无法可靠判定。未完整观测的运行单独标注，旧记录缺字段时视为未知。

可用 `--case hourly-zero,mom` 选指定题（仍各跑三次），`--list` 可查看同一套件的题目 ID。续跑保持相同的题目、顺序和配置。

Claude 评测轨迹中，从第二个请求开始可记录 `prefixPreserved`，表示发给内网推理服务的模型模板和上一轮消息前缀是否一致。服务明确返回提示用量及缓存命中 Token 时，同时记录 `promptTokens` 和 `cachedTokens`。这些指标只在评测轨迹中保留，原始请求和比较用的哈希留在任务进程。前缀一致和实际缓存命中分别观察。

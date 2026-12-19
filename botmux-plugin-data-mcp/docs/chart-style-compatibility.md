# 原生图样式兼容

结果送出前，插件对完整的 vega-lite / vegalite 代码块做显示层清理，之后沿用宿主的格式校验与降级：

- 删除顶层 width、height，data.name。
- 删除 encoding 各通道的 scale、axis、legend、sort，以及 encoding.xOffset、encoding.tooltip。提示字段对应的 data.values 保持原样。去掉 xOffset 后柱图会按宿主当前能力堆叠显示，不能保证并排。
- 删除 mark 对象中明确属于样式的 color、fill、stroke、opacity、fillOpacity、strokeOpacity、strokeWidth、strokeDash、size、cornerRadius、cornerRadiusEnd、cursor。

另兼容只有 spec/path/skipped/warnings 外壳的图表返回对象，取出 spec 后复用同一清理；审计以 result.spec 记一次。含 facet、layer、transform 或其他结构的对象不当作外壳拆解。

只删除这些字段，不改 data.values、数值原文、字符串、field、type、title、mark.type 或数据行顺序。字符串/数字使用原始 JSON token，不做 parse→stringify 的数值转换；字符串里面恰好叫 name、width、sort 的业务字段不受影响。未知结构、transform、表达式、外部数据 URL 等仍交给宿主处理；不增加插件自己的格式拒绝规则。JSON 不完整或有语法错误时保持原样。

清理在现有数字核对与 seal 之前完成；重复发送准备是幂等的，不改变已封印正文。仍沿用原有 20KB 容量恢复和两条投递路径。普通代码块中的图表示例不处理。

审计记录 chart_style_removals（按固定字段类别累计次数），不记录被删字段的值、正文、数据或图表 JSON。worker 和持久审计出口再次投影过滤；没有清理时不增加字段。

回归使用独立整数序列和抽象指标：实际宿主转换前不支持、清理后接受；数据 token 与字段不变；数字核对开/关；两条发送路径；重复准备；seal 和有界审计。没有调用真实模型、数据库或发送飞书卡片。

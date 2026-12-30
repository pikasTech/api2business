# 上游管理规格

- 本文件定义上游资产管理的边界和权威入口；可执行算法、配置字段、作用域终态、
  错误阶段与验收顺序唯一见
  [上游与调度](../../skills/api2business/references/upstream-scheduling.md)。
- 页面金额、API 美元与人民币估值的区别统一见
  [金额与币种展示规格](monetary-units.md)。
- 管理列表横向滚动时保留账号和编辑入口，长分组名可单独展开。
  分组 ID 和名称独立去重，不按顺序配对。点击分组和网址都不触发编辑。
- 运行事实使用完整 authority tuple：
  - owning YAML 负责平台、分组、功能开关、周期和模板文件；
  - V2 作用域负责账号范围、评分、优先级、探活和深链；
  - Api2Business API/Worker 负责排队读取、长流程和最终回读；
  - Sub2API 原生接口负责账号和上游的实际写入。
- Codex、Claude、Grok、DeepSeek 和 Gemini 是平等作用域；作用域之间不得通过历史标签、URL 或混池结果
  互相推断账号归属。

## 上游与号池的报告标识

- 聊天回复、对账、巡检、告警和调度报告中，每个上游或号池都要在同一条或同一行写明名称和编号。
  上游同时列出不含凭据的 URL，号池有独立 URL 时也列出。不得只报编号。
- 区分账号编号和号池编号。一个池含多个上游时，逐个对应名称、URL 和账号编号。
  名称缺失时用已核实的 URL 标识，不能把某个成员的地址当作整个号池的地址。
- 示例：百度千帆 Token Plan 个人版（账号 1582，https://qianfan.baidubce.com/v2/tokenplan/personal）。

## 新增 GPT 上游的默认业务分组

新增 OpenAI API-key 上游时，未另行指定分组就按下表分配。
全部账号加入保不降智组，按账号类型选择另一个业务组。

| 账号类型 | 保不降智 | GPT Pro/Plus 混池 | UltraFast |
|---|---|---|---|
| 普通账号（含 pro、plus、63a） | 加入 | 加入 | 不加入 |
| UF（UltraFast） | 加入 | 不加入 | 加入 |

创建前从当前平台的有效业务组解析 ID，显式传入完整业务分组。
各账号的私有探活组由[新上游初始化](../../skills/api2business/references/upstream-scheduling.md#新上游初始化)单独绑定。
这项默认分配只用于新增账号，不自动调整存量账号。

## 手动探针选题

- 手动探针不调整账号调度；选题和质量判据见[手动工具探针](../../skills/api2business/references/upstream-scheduling.md#手动工具探针)。
- 自动探活沿用既有评分和调度规则；切换与验收见[自动空闲探活选题](../../skills/api2business/references/upstream-scheduling.md#自动空闲探活选题)。

## 订阅模型退役

- 对显式声明的 OpenAI 订阅分组，在选路前拒绝退役模型并取消展示。
  提示可用的替代模型，由调用者决定是否切换。保留鉴权、计费与其他分组的语义。
  规则、配置、热更新和复验只见[订阅模型退役](../../skills/api2business/references/upstream-scheduling.md#订阅模型退役)。

## 转接 API-key 上游策略

- 转接 API-key 上游的池模式与临时调度策略唯一由
  `operations.upstreamManagement.convertedApiKeyPolicy` 声明，语义和配置合同只在本节定义。
  - 匹配条件是账号 `platform` 属于 `platforms` 且规范化后的 `base_url` 属于 `baseUrls`；
    两个条件必须同时满足，不按账号名、供应商历史或作用域标签推断。
  - 命中账号的 `pool_mode`、`temp_unschedulable_enabled` 和临时规则必须分别等于
    `poolMode`、`tempUnschedulableEnabled` 与启用时的平台模板规则；该策略关闭临时调度时，
    规则必须为空数组。
  - 手工检查与写后回读按相同的模板字段比对。运行时补充的非模板字段不改变核验结果。
    规则解析失败、类型错误和请求账号未返回分别报告，均不能按空数组或核验成功处理。
    缺少池模式时沿用原生默认关闭语义。
  - 策略适用于创建、更新、模型费率同步、探活隔离、初始化、模板全量同步、写后回读和自动运维修复。
    没有显式 credentials 的改名、分组或费率更新不得借此重写模板字段。
  - `opencode 转 DS` 与 `commandcode 转 DS` 是当前实例，不是按名称维护的例外；未来同类账号只要命中
    owning YAML 的平台与地址交集，就适用同一策略。
  - owning YAML 是该策略唯一的值来源；代码只负责匹配、写入和回读，skill、自动任务提示词和
    UI 文档只交叉引用本节，不复制第二套规则。
- 账号创建、分组、并发、优先级、成本和切号模板必须按平台作用域收口。
  - 新建、恢复及首次进入 Codex 调度范围时，初始优先级与最低通过数共用
    [糖果题提档规则](../../skills/api2business/references/upstream-scheduling.md#糖果题提档)。
    批次回读按[账号恢复与提档自查](../../skills/api2business/references/upstream-scheduling.md#账号恢复与提档自查)执行。
  - Codex、Claude、Grok、DeepSeek、OpenCode 与 Gemini 各自使用独立模板文件，禁止跨平台套用。
  - OpenCode Free 实验作用域中的每个上游账号必须唯一绑定一个 Sub2API 账号。
  - 聚合多个 OpenCode Free 上游的私有池账号不得进入该实验作用域。
  - 单账号限流后的切号仍由 Sub2API 在该作用域的可用账号集合内完成。
- 每个新上游在同一创建作业中完成模型发现与 `model_mapping` 同步、同平台切号模板、
  私有探活绑定和手动探活。
  - 模型映射同步必须先于初始化和探活，并在回执中单独返回 `modelSync`。
  - 只有 `modelSync.ok=true` 且账号同步结果的 `persisted=true` 才能计为完成。
  - 同步失败、空模型或回读不一致必须保留稳定账号 ID、写入可见 warning，并将终态标为
    `partial`，不得静默继续为 `ready`。
  - Codex API-key 必须强制 Responses；DeepSeek 与 Gemini API-key 固定使用 Chat Completions；其他平台不套用该协议选项。
  - 初始化保留用户指定业务分组，不从候选白名单推导分组写入。
  - 配置核验、实际请求和无匹配模型的跳过分别计数。配置或请求失败、在途跳过返回部分完成。
    无匹配模型的账号不计入请求通过数。所有情况均保留稳定账号 ID。
  - 已创建账号可复用同一初始化操作补齐，无需再次提交供应商密钥。
  - 详细终态和重试规则见
    [新上游初始化](../../skills/api2business/references/upstream-scheduling.md#新上游初始化)。
- 模板规则更新的全量应用范围与验收只见
  [切号模板同平台全量同步](../../skills/api2business/references/upstream-scheduling.md#切号模板同平台全量同步)。
- 已声明的预期模型能力在某个上游不存在时，应尝试其他可提供该能力的候选。
  - Codex 的 `gpt-6.1-sol` 属于预期能力。
  - 具体切号状态码、关键词和冷却时长只由 owning 模板声明。
  - 全局分组路由失败与已选上游能力失败必须分开归因。
- 探活必须先完成同作用域的手动核验，再由 owning YAML 的
  features.idleProbe 打开自动探活；探活记录、普通请求记录和轮次终态缺一不可。
  - worker 允许列表与页面 `profiles` 投影的对齐只见
    [上游与调度](../../skills/api2business/references/upstream-scheduling.md#失败或误判模式)。
- 模型同步的平台禁令与别名收敛由
  `operations.upstreamSchedulingV2.modelSyncPolicy` 唯一声明；DeepSeek、OpenCode 和
  CommandCode 一律不得开启自动同步上游模型。
- `automaticDisabledPlatforms` 命中作用域平台时，配置校验必须失败，worker 和 Temporal
  也不得创建或保留自动计划；缺少策略时只能兼容自动同步全部关闭的旧配置。
- 禁止自动同步不等于禁止手动同步；手动同步仍须单账号试点、workflow 或命令终态核对，
  并在写后回读映射。详细字段、别名表和防复活要求见
  [上游与调度](../../skills/api2business/references/upstream-scheduling.md#模型同步平台禁令与别名收敛)。
- `canonicalModels` 把
  `DeepSeek-V4.1-Flash-1017`、`DeepSeek-V4.1-Flash` 和
  `deepseek-v4.1-flash-1017` 收敛为唯一键 `deepseek-v4.1-flash`。
  - 映射值必须是该账号上游真实支持的模型 ID；DeepSeek 优先无前缀 canonical，
    CommandCode 优先其带前缀 canonical，OpenCode 使用账号实际上游 ID。
  - 只有上游不存在 canonical 时，才允许 value 使用 `deepseek-v4.1-flash-1017`。
  - 归一化必须幂等，且不得改动 `base_url`、API key/token、header、分组、并发、
    优先级等非映射字段。
  - 近 7 天确有旧变体真实流量时，只允许通过 `retainAliasesUntil` 限时保留别名；
    保留的别名必须指向 canonical 的实际上游值，到期后的手动同步必须移除别名键。
- 共享钱包别名、账号余额投影、失败保留和额度缓存的唯一口径见
  [额度监控](../../skills/api2business/references/quota-monitoring.md)；本规格只要求
  充值账本、账号成本和质量样本保持各自边界，不把共享余额重复计入这些数据面。
- 额度监控可通过 owning YAML 的
  `operations.upstreamManagement.quotaMonitor.excludedWalletKeys` 隐藏没有经营分析意义的
  自有钱包；请求采样和完整账号缓存仍保留，但额度监控样本在构建与持久化前就过滤，后续
  余额、成本、产出、历史曲线和分组汇总不会受该钱包影响；调度和其他上游管理页面不变。
- 账号质量、池级综合分和优先级排序的边界见
  [账号评分规格](account-scoring.md)；算法仍只维护在上游与调度参考中。
- 按源组增删目标组成员时，只对当前成员做一次变更，保留源组、其他业务组及私有探活绑定。
  账号分组、启停状态、探活质量与调度优先级分别核验。
  操作与复查见[按源组批量增删成员](../../skills/api2business/references/upstream-scheduling.md#按源组批量增删成员)。
- 充值、模板、分组、探活隔离和优先级写入都必须先展示计划，再确认、执行和回读；
  HTTP 受理、工作流运行中或页面成功提示不能替代终态。
  提交时固定本次账号、金额和充值幂等键。等待期间改动的草稿不随旧请求提交，
  切换弹窗后仍可在页面查看原作业回执。
- API Key、Token 和其他 Secret 不进入日志、响应、账本、URL 或命令参数；只保留 presence、
  fingerprint 或有界脱敏摘要。
- 该规格不复制评分公式、切号关键词、缓存状态机或 CLI 完整用法；发生冲突时以
  上述详细权威和 owning YAML 为准。

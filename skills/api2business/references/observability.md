# 固定窗口巡检

- 指标语义唯一见 [运维观测规格](../../../docs/specs/operational-observability.md)。
- 自动任务的状态、风险处置与充值报告格式统一见
  [巡检邮件呈现](../../../docs/specs/operational-observability.md#巡检邮件呈现)。
- 自动任务的模型纳入范围和 Luna 排除只见
  [自动运维的模型范围](../../../docs/specs/operational-observability.md#自动运维的模型范围)。
- 不处置事项和协助范围只见
  [巡检处置范围](../../../docs/specs/operational-observability.md#巡检处置范围)。
- 余额存在但消耗停滞的判定与上游可用性维护见
  [余额存在但消耗停滞](../../../docs/specs/operational-observability.md#余额存在但消耗停滞)。
- QQ 渠道新上游与零余额复活建议见
  [上游与调度](upstream-scheduling.md#qq-渠道上游发现与零余额复活建议)。
- 工具改进与复验见
  [自动运维工具与技能自助改进](../SKILL.md#自动运维工具与技能自助改进)。
- Web 入口由 owning YAML 的公开域名解析，路径 `/observability`。
  - 页面 URL 的 `report` 参数读取冻结报告，刷新按钮另建最近两小时报告。
- 所有 Sub2API 数据均由单连接 broker 读取；不允许旁路 SQL。

## 首屏测量

- 先读[首屏计时口径](../../../docs/specs/operational-observability.md#网页首屏性能)。
  直接进入 `/observability#web-performance` 只读统计。切换实际访问与验收探测，
  选择页面、指标、版本和尺寸，展开查看成功、失败与提前离开的分段和样本数。独立入口截图使用
  `web screenshot --profile web-performance --over-api <绝对 http(s) URL> --json`。
- `observability web-performance --over-api <绝对 http(s) URL> --json` 返回最近 24 小时分组。
  可同时使用带时区的 `--start` 和 `--end` 比较同一时段。
  按[首屏计时口径](../../../docs/specs/operational-observability.md#网页首屏性能)分来源核对。
  面板来回切换时同一窗口每类最多读取一次，迟到响应不能替换当前选择。
  有写入错误时同时检查 HTTP 状态、管理接口和网页样本。出现只读事务写入错误，
  复测[经营库连接隔离](upstream-scheduling.md#经营库连接隔离)，验证写入条数与事务回滚后的实际记录。
- `web screenshot --profile ranking --screen mobile --over-api <绝对 http(s) URL> --json`
  直接从手机宽度导航，换成 `desktop` 测桌面。省略 `--screen` 采集全套布局。
  使用 `--profile home` 检查根路径直达调度页。通过目录可从任一页面进入性能面板。
  调整窗口后截取的手机画面只验证布局，首屏时间归属导航时的视口。
- 核对浏览器标记与首屏真实数据。发现延迟先区分请求启动晚、后端排队、
  响应下载或主线程绘制慢。用量页核对随文档返回次数、摘要绘制及完整首屏。
  关键数字绘制看浏览器直接观测的时间。只有动画帧估算时标注估算，不相互替代。
  资源加载事件在文档捕获阶段监听。正式域名同时核对资源计时与聚合结果，不能只依靠模拟事件。
  脚本未启动时先核对下载失败及独立脚本恢复记录，核对首次读取有没有重复。
  对首批脚本分开发出前等待、响应等待和下载，核对重复传输。
  页面跳动时分别看首个偏移和主要偏移，交叉核对完整样式、数据与图表就绪时间。
  宽表格需在桌面和窄屏核对相邻列、展开内容和横移后固定列，整页无溢出仍可能遮住金额。
  将增量刷新与首次读取分开。看切换 7 天、30 天和自动刷新时间，核对费率读取与用量排队。
  缺少真实访问样本时另列验收探测。隔离库对照要保留生产默认规划选项，再单独测试优化项。
  巡检主报告完成后还要核对探活成本就绪、经营库、用量查询和排队时长。
  查询有变更时，固定同一 `--end` 对比天数、金额、覆盖率和未知记录。
- 对比前后固定页面、视口和缓存状态。
  需要确认主线程长时间占用时，可由管理 CLI 单次运行
  `observability web-performance --profile cpu --over-api <绝对 http(s) URL> --json`。
  按 20 毫秒间隔采样约 20 秒，不带历史窗口。
  用 `started`、`elapsedMs` 与 `recentLoopMaxMs` 对齐时间段，
  核对 `top`、`seconds` 的文件、函数和命中数。空闲时样本很少，不能反推请求耗时。

## 最短操作

- [巡检执行与交付](../../../docs/specs/operational-observability.md#自动巡检执行与交付)
  的作用域与命令见[首批](../../../docs/specs/sub2api-patrol.md#新全巡首批)和[补查](../../../docs/specs/sub2api-patrol.md#额度和补查)。
  复用 report.id 和 report.window。仅追踪单域自动探活时，直接走[自动探活复盘清单](upstream-scheduling.md#自动探活复盘清单)。
  对象列表用 `columns` 和 `rows` 表示，空列表保留 `[]`，没有可读值用 null。
  `snapshots` 下按 scope 关联 summary、pool、priority、cache，缺自动轮时没有对应 priority 行。
  `details` 以域名为键，保留失败来源、账号样本、省略数、探活与停滞现状。
  探活成本始终在顶层 `probeCosts`，原始报告摘要在 `report`。这两项只在请求相应来源时出现。
  显示被截断时分读同一份内存投影，不重采。不得保存原始响应，使用后清理本轮临时文件。
  默认返回完整备付与复核线索，已给出钱包测算时按 `walletKey` 关联。
  `--summary` 只供预览，最多三条充值复核、备付建议和额度供应商记录，另有总数和省略数。
  其余补查项在 `results` 下。
  `reserves.advice` 列钱包测算，`recharge.review` 列账号复核线索。
  `basis` 区分滚动消耗、完整日峰值和窗口日均。先看 `walletSchedulable` 和近期需求。
  `errors` 非空时继续用 `results` 中成功项，按 `issues` 定位异常钱包，无需重跑全巡。
  交叉核对原币种、近期需求与可调度状态，按[钱包口径](../../../docs/specs/operational-observability.md#钱包与实际成本)分表。
  批量额度刷新已在 results.workflow 核实终态和覆盖时无需再查。仅未终态、缺项或读取失败时沿原 ID 使用
  `upstreams status --id <workflow-id> --summary --over-api https://api2business.hwpod.com --json`。
  核对 `terminal`、`targetCount`、`succeeded`、`failed` 和 `quotaWindowCoverage`。
  缺少单项证据时才去掉 `--summary`，用 jq 筛选目标字段后读取。
  整组回执遗失才给 followup 加 `--resume`，返回与 patrol 同形的报告、当前快照和原截止时间的探活成本。
  仅缺部分来源时单用 `--only snapshot.codex,probeCosts,coverage.claude` 等，按 errors 键选择，
  不与 `--workflow-id`、`--summary`、`--resume` 合用。工作流单用 status。
  仅需报告摘要用 `--only report`。明细用 `observability get --id UUID`，按需加 `--include-records`。
  get 的报告字段直接在顶层，不包含快照、探活成本或实时补查。
  以下是单项入口，不要求逐条重跑。

```bash
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability --help
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability check --rounds 3 --over-api <absolute-http(s)-URL> --json
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability report --over-api <absolute-http(s)-URL> --json
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability consumption-stalls --over-api <absolute-http(s)-URL> --json
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability costs --over-api <absolute-http(s)-URL> --json
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability probe-costs --days 7 --over-api <absolute-http(s)-URL> --json
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml observability get --id <报告ID> --over-api <absolute-http(s)-URL> --json
```

- 显式窗口同时传 `--start` 和 `--end`，使用带时区的 ISO 时间。
- 默认输出最多十条钱包及成本明细，保留总数、省略数和报告 ID。
  - 完整详情用 `--include-records`，不要把省略误判为服务端缺数据。
  - 跨窗口脚本统一读取 `walletRecords`、`walletSummary`、`cost.accountRecords` 和
    `cost.accountSummary`；限长与完整模式都保留这些结构，不再按 `wallets` 的数组/对象形态分支。
- `check` 逐轮保留额度、候选和 broker 的时间、耗时及错误。
  - 某次失败不会终止后续采集，也不会被后续成功覆盖。
  - 无收费推理、余额采样、充值或调度操作。
- `report` 保存观测结果；`get` 不重新计算历史报告。
  - 改目标后用新报告验收，不覆盖旧报告，也不使用当前规则改写旧标签。
  - 严格比较在舍入前完成；页面只负责显示报告已保存的目标与比较符。
  - `api2business.httpFailures` 保留最多 100 条管理 API 5xx 的完成时间、模板路径、状态码、
    耗时和实例身份；`httpFailureSummary` 给出总数、返回数和省略数。该字段只用于定位聚合缺口，
    不保存请求正文、用户身份或凭据。
- `consumption-stalls` 独立读取当前与上一同口径窗口，只返回真实用户请求和实际成本口径下的停滞读模型。
  - 报告同时包含 `consumptionStalls`；强触发按钱包和平台聚合为稳定 `alertId`/`fingerprint`。
  - 逐账号保留 `healthy`、`consumption-stalled`、`watch`、`demand-insufficient` 和排除原因，不把低优先级回填解释为健康。
  - `alerts` 按钱包聚合；逐账号强触发证据从 `records` 取 `classification=consumption-stalled`、
    `reasonCodes` 仅含 `zero-consumption-both-windows` 或 `consumption-drop-exceeded`、
    新鲜正余额且 `platformTrafficDropPercent` 低于 max 阈值；报告分别写账号级信号数与钱包级 alerts 数，不互相替代。
  - owning YAML 字段为 `observability.consumptionStallDropPercent`、`consumptionStallMinimumDemandRequests` 和
    `consumptionStallMaxTrafficDropPercent`；缺省值分别为 90、1、50。
- `costs` 默认独立读取过去 168 小时的逐日成本与共享钱包余额。
  - 绕开错误日志、SLO 和用户归因查询，避免服务质量长窗口失败同时阻断充值分析。
  - 保留钱包关联账号、优先级、余额来源时间、逐日已知成本和缺失记录数。
  - JSON 始终提供稳定投影：`walletRecords`、`walletSummary`、`cost.accountRecords`、
    `cost.accountSummary`。自动任务不得再根据七日/短窗口返回数组或对象的不同形态写分支。
  - `walletSummary.total/omitted` 与 `cost.accountSummary.total/omitted` 表示完整集合和当前投影省略数；
    `--include-records` 只展开记录，不改字段身份。
  - `recent24Hours` 精确读取结束时刻之前 24 小时，含成本覆盖与实际覆盖秒数。
    - 不把今天截至当前的日历桶当作最近 24 小时。
  - 同金额倍率的重复采样压缩为变化点，保留历史时序，不用当前倍率倒填历史。
  - 缺失成本仍为未知；已知成本可用于保守估算，不能当作完整成本或续航保证。
  - 未来 24 小时预算的取数和余量只见
    [运维观测规格](../../../docs/specs/operational-observability.md)，不在这里另写公式。
  - 历史不足时的估算、备付与不处置例外统一服从上述规格，不另设规则。
- `probe-costs` 默认读取配置时区最近七个自然日的探活成本、分布与阈值判断。
  - `--days` 可设 1–90，`--end` 使用带时区 ISO；省略结束时刻时以当前时刻为 `asOf`。
  - 每日与窗口均保留未知成本、缺失记录、覆盖率和部分日标记。
  - 正式页面的“探活成本”区块读取同一 API；刷新按钮同时刷新报告和探活成本。
  - 指标、未知处理、预算与趋势语义只引用
    [探活成本](../../../docs/specs/operational-observability.md#探活成本)，不在本文复制公式。
  - 2026-11-14 用户批准的成本控制基线：探活固定前缀缩短到 128 个示例（约 1K token，
    仍高于 1024 token 的最小缓存长度）；作用域周期为 codex 180 秒、claude 900 秒、
    grok 180 秒、deepseek 120 秒、gemini 900 秒。调整时按作用域显式设置，不整体回退到旧的 90/300 秒。
- 成本范围、非 API-key 的“不需对账”和覆盖率分母只见
  [钱包与实际成本](../../../docs/specs/operational-observability.md#钱包与实际成本)。
- `upstream-scheduling-v2 snapshot` 的缓存读取、刷新与互斥参数只见
  [上游与调度](upstream-scheduling.md)及其引用的项目技能。
- 报告同时保存 `businessLimitBreakdown` 和 `ttftBreakdown`：
  - `businessLimitBreakdown` 按下游用户、API Key、入口和模型统计余额不足请求，包含用户 ID、
    用户邮箱、Key 名称、首末时间和请求数；该字段不包含 Key 密文。
    - 包含 `API_KEY_QUOTA_EXHAUSTED` 与 `API key 额度已用完` 的明确额度限制。
    - 用户账户余额为正不代表其 API Key 额度仍可用；两者分别披露。
  - `ttftBreakdown` 按模型和上游账号统计流式 TTFT 的样本数、P50、P95 和最大值，避免少量
    慢模型样本被全局 P95 隐藏。
  - 发现成功率或 TTFT 异常时先看这两个分解，再决定是下游余额、单个供应商模型还是公共运行面问题。
  - 服务质量与下游账务的最终判定只见产品规格的
    [服务质量归因](../../../docs/specs/operational-observability.md#服务质量归因)。
  - 本文只定义报告字段和 Api2Business 数据入口。

## owning YAML

- `observability configure --file <JSON> --confirm` 合并所给字段到 owning YAML。
  - 单字段变更不要求复制全部现有设置；回执返回变更前后值。
  - 例如 `{"sub2apiSuccessPercent":95}`；比较边界唯一见规格。
  - 已有截图 profile 保持原有设置，只在缺失时初始化。
  - 不传 `--confirm` 只预览。

  - 修改后使用 `native start --component all` 应用同版本配置。
  - 可选 `httpIdleTimeoutSeconds` 写入 `runtime.httpIdleTimeoutSeconds`，范围 1–255 秒。
- JSON 字段：
  - `sub2apiSuccessPercent`：Sub2API 成功率百分比目标。
  - `sub2apiTtftP95Ms`：TTFT P95 毫秒目标。
  - `api2businessNon5xxPercent`：管理接口非 5xx 百分比目标。
  - `api2businessLatencyP95Ms`：管理接口 P95 毫秒目标。
  - `walletFreshnessSeconds`：余额证据陈旧阈值。
  - `retentionDays`：管理 API 请求观测保留天数。
  - `probeCostDailyBudgetCny`：每日探活成本预算，`null` 表示只报趋势。
  - `probeCostTrendFactor`：相对近七个完整日中位数的趋势倍数。
- 未配置时不启动请求采集，报告入口明确返回未配置。
- 独立系统目标仅用于显示；不作为调度、充值或发布门禁。

## 证据判断

- broker 的观测时间、进程身份和源查询时间分别核对。
  - 状态接口不能经过持久响应缓存；最近完成时间较旧也可能只是没有新查询。
  - 重启重置计数，不能拼接不同进程的累计值。
- 新采集部署不足窗口长度时，管理接口 SLO 显示覆盖不足。
  - 无样本、采集写入失败和重启间隙都不能显示达标。
- 共享钱包的余额只计一次，保留贡献账号、源时间与冲突标记。
  - `null` 不能经 `Number(null)` 变成零。
  - 陈旧的正余额是旧证据，不能当成此刻可用额度保证。
- 成本必须披露缺少账务字段、供应商倍率或历史币种政策的记录数。
  - 只有源证据不晚于使用记录时才能计入已知成本。
  - 优先使用已有额度采样中保存的 detected 倍率及币种换算，再按每条请求时间匹配。
  - 采样缺少供应商倍率但保存了钱包人民币估值时，用请求时点 `rate_multiplier`
    乘该钱包历史估值作为保守上限，并单独披露这类记录数。
  - 账号没有自己的采样时，复用同一钱包最早的历史估值锚点。
  - 当前倍率和当前币种政策不可反填历史。
  - 已知部分可为零；完整成本未知必须保持 `null`。
- 既有 HTTP 502、后续读取成功和发布重启分别记录。
  - 仅凭最新健康正常不能追认历史根因，更不能宣称持续恢复。
- `errors aggregate`/`diagnose` 的按账号查询在窗口内无命中时返回 HTTP 409
  `account selector resolved no recent errors`；这是“零条”证据，不是查询失败，
  不重试、不当未知。只有非 409 错误才按查询失败处理。
  - 有账号、`error_phase=routing`、上游 401/403 的错误归 `upstream_permission`，
    不得落入 `business_limit`；`business_limit` 只表示下游用户或 API Key 额度限制。
- `errors list` 默认剔除探活流量，并返回 `probeRowsExcluded`。
  - 探活身份：`api2business-probe-*` Key、monitor-user 邮箱或 probe 分组。
  - 探活行仍带 `probe=true`，且 `customerVisible=false`；探活 403 不是客户可见错误。
  - 管理员请求保留在错误列表并标记 `internalIdentity=true`，但不计入客户可见错误。
  - 需要核对探活失败时用 `errors diagnose` 的独立口径，不从错误主列表推断事故。

## HTTP 慢请求

- 上游语义与复现实验边界唯一见
  [Bun HTTP 服务空闲超时](/root/unidesk/.agents/skills/docs-bun/references/server-timeouts.md)。
- 产品排查对照公开请求耗时、应用记录和代理日志。
- `runtime.httpIdleTimeoutSeconds` 与已有查询、排队预算协调，保持有界。
  - 未显式配置时从 owning CLI 时间预算派生，上限遵循 Bun 的 255 秒。
- 不把一次恢复解释为历史每一次 502 都由同一原因导致。

## 验收

- `observability verify --over-api <absolute-http(s)-URL>` 经正式 broker 执行只读 CTE 夹具。
  - 不读取业务记录、不写表；覆盖窗口边界、重复 ID、重试恢复、探活与历史成本。
  - 同时运行真实池级 SQL，验证大量语音样本不挤占文本窗口、不影响分数或延迟。
  - 还核对成功优先去重、切号恢复、错误窗口和模型字段边界。
  - 排除范围与刷新终态只见 [不提供语音服务](upstream-scheduling.md#不提供语音服务)。

```bash
bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.yaml web screenshot --profile observability --id <报告ID> --over-api <absolute-http(s)-URL> --json
```

- `--account <账号ID>` 在同一冻结报告中筛选共享钱包，关联账号仍完整显示。
- 截图和邮件流程复用 [项目技能](../SKILL.md)。

## 原生调度诊断补充

- `reads runtime --group <正整数> --platform openai|anthropic|grok|deepseek|opencode_go|command_code|gemini --over-api <绝对URL>`
  读取当前可用性、并发与 `nativeVersion`。
  - 版本来自 Sub2API `/admin/system/version`，不以配置镜像标签代替。
  - 版本查询失败单独显示未知，不丢弃成功取得的容量证据。
  - 该入口只读，不提供历史排队或单次会话选路结论。

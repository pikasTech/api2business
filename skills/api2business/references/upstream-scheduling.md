# 上游与调度

- 本文是 Api2Business 上游、评分、探活、切号和作用域调度的唯一详细权威。
- Api2Business `SKILL.md`、UniDesk `unidesk-sub2api` 入口和项目规格只保留路由摘要，
  不复制本文的算法、开关或终态判定。
- 余额、共享钱包别名、额度缓存和失败保留的唯一详细口径见
  [额度监控](quota-monitoring.md)；本文只引用其结果，不重新定义余额来源。
- 创建、分组、切号和配置生效在本文前半。
- 稳定性观察见下文「稳定性观察与用户报错」。
- 评分、容量与冷却见下文「评分、容量与冷却联动评估」。
- 探活覆盖见 [账号操作](account-operations.md)。

## 手动工具探针

### 题面与提交模板

运行时逐字读取下列文件。仅在对应模板中维护正文，文档和代码不复制题面。

- [单工具描述](tool-probe-description.md)、[算术指令](tool-probe-prompt.md)、
  [固定糖果题](tool-probe-candy.md)。
  提交参数分[普通函数](tool-probe-payload-function.md)、
  [自定义工具](tool-probe-payload-custom.md)和[糖果题](tool-probe-payload-candy.md)。
- [组合题](combo-probe-prompt.md)与[单工具对照](combo-probe-single.md)
  读取[求和](combo-probe-sum.md)、[自定义工具](combo-probe-custom.md)或
  [普通函数](combo-probe-functions.md)片段。

### 算术、双工具和缓存组合题

- 手动选择任一启用作用域的就绪账号；作用域、平台及可用分组必须匹配。不恢复账号，不改评分或调度。
- `mixed` 同轮调用普通函数提交和、自定义工具提交积。`functions` 是显式对照题，使用两个不同 JSON 函数；不自动降级，不证明自定义工具通过。
- 两个工具在对应协议的标准 `tools` 中声明；不依赖 Codex 的 `additional_tools` 扩展。需测试扩展本身时使用独立 `tool-probe`。
- 两个请求使用相同工具定义及固定算术前缀；随机题号与操作数只放末尾。按名字而非顺序核对恰好两次调用、不同 ID、题号和运算值；不执行模型代码。
- 首轮通过后生成两个独立随机回执，次轮必须准确返回按工具绑定的回执，并且**该次请求**的用量明确报告缓存读取大于零。缺字段保留未知，不能用首轮命中替代。
- 每道题只出一个 `qualityOk`。记录题型、传输协议、阶段、原因、请求标识和缓存证据；网络或账号不可用不证明模型不支持。
- 组合未通过时只报告 `toolIssues` 和已观察的声明工具名。任何失败均结束本题，不追加单工具探针；两种探针不互相触发。

### 单工具题

- 独立操作 `accounts tool-probe`。标准工具模式 `exec`、`submit_sum`、`submit_product` 适用于启用的作用域，按所选模式仅声明一个工具。
  每次独立生成算术题、题号和回执，无须先跑组合题。工具调用、算术和回执正确即通过。
- 保留固定前缀；只观察回执轮的缓存用量。`cacheHit=true` 表示读取量大于零，`false` 表示明确为零，`null` 表示没有证据。
  缓存不参与单工具判题；不把首轮命中当作回执轮命中，不因缓存未命中或缺字段重试。

- Codex 作用域的 Responses 路由支持工具题；既有数字题保留。
  每个账号、模型、题型每轮只有一个 `qualityOk` 布尔结果；错误阶段、请求 ID 和耗时只用于诊断。
- 默认沿用 Codex 的 `additional_tools → functions → custom/exec` 声明。
  普通函数题单独声明 JSON 参数；普通函数成功不能替代自定义工具成功。
- 首轮给随机题号，必须收到完整响应和唯一匹配的调用；流事件与终包不能给出矛盾的调用。
  校验类型、名称、`call_id` 与题号。仅声明一个 `exec` 时接受裸名或正确限定名，不接受错误命名空间。
  自定义输入只解析 `text('题号:答案')`，不执行 JavaScript 或 Shell。
  `codex-custom` 校验加法结果。糖果题校验固定答案，见下方[糖果题规则](#codex-糖果题轮转和扣分)。
- 首轮通过后才生成独立随机回执，以原 `call_id` 对应的工具输出交给模型。
  次轮须正常结束且只输出回执（容忍首尾空白）。错型、错值、截断、不可用或超时均不通过。
  超时或传输失败仅说明本轮未通过，不证明模型缺少工具能力。
- 手动工具探针只消费已就绪的单账号隔离绑定，不创建绑定、不启动服务、不恢复停调账号，
  不触发调度或计分。结论仅覆盖被测账号、模型与网关路径。命令见[账号操作](account-operations.md#手动选题)。

## 自动空闲探活选题

- 每个作用域从 `idleProbeMode` 选一道题；缺省 `math`，`submit_sum` 跨域，`codex-custom`（加法）和 `codex-candy`（固定糖果题）仅限 Codex。
- `features.idleProbe` 仍独立决定是否排程；通过 `config idle-probes --file <策略.json> [--confirm]` 预览或应用。
  糖果题沿用单次试验的题号、工具和回执校验，wrong_answer 表示答案错误，unexpected_text 表示首轮出现文字。
  糖果题配置见[糖果题提档](#糖果题提档)。`enabled` 可选，不传则不改启停。恢复 `math` 不删除历史。
- 单工具题复用就绪的单账号隔离绑定，只试本轮所选模型，不切模型或回退数字题。缓存只观察回执轮。
- 质量按题、计量按请求。历史一条题证据包含首轮和回执轮各自的请求 ID、HTTP；首轮失败没有回执轮。
  首轮与回执均进入正常网关用量；可靠性评分不把准备调用再当一个成功，不把无归属的传输错误算作业务失败。

**换题自查清单**

- 先确定所测能力。需要复现自定义工具错型时，用同模型、同题型比较异常账号与正常对照；普通函数成功不能替代自定义工具通过。
- 仅首次启用的作用域先手动核对 HTTP、`ordinaryLogRecorded` 和轮次终态。只改已启用作用域的题型时，不为证明自动生效重跑手动轮次。
- 从仓库根目录一次核对所有目标。`--since` 填此次切换时间，不用昨天的成功轮次验收今天的配置：

  ```bash
  bun skills/api2business/scripts/api2business-cli.ts accounts idle-probe verify \
    --scope "$SCOPES" --since "$SWITCH_TIME" --over-api "$API_URL"
  ```

- 核验只读，不发送探针。每域取窗口内最新自动轮次：终态、实际题型和 HTTP 证据证明已执行。
  `partial` 或 `failed` 可以证明题型已生效，不证明账号答对。跳过、无证据或混入旧题型均退出非零。
  `--json` 给出轮次 ID、质量失败原因及回执轮缓存计数；没有回执轮不计为缓存未命中。
- 只下钻未解释的异常作用域；用 `accounts idle-probe history --scope <域>` 查看终态明细。历史缺轮次时，用 worker 日志的 `operationId` 对齐活动错误。
- 账号质量、评分与最终优先级分别回读。相对排名可能使扣分账号仍然提档；不手工降档，不新增调度规则，不从单个账号推断整个模型供应商。

### Codex 糖果题轮转和扣分

- 自动糖果题分配[热门和恢复席位](#热门账号加密检测与恢复)后，普通轮转先选评分窗口内未测账号，按分数降序补测。
  已测账号按专用分组上次请求时间从早到晚轮转。
  业务流量充足也参与。保留模型匹配、可调度状态、绑定和每轮数量限制。
- 评分保留期按单题完成时间计算，含起点、不含截止时刻。跨窗口轮次逐题核对。
  每个账号先关联客户端和网关请求标识，再取最近五次可计分的自动糖果题。
  同题的首轮、回执和重试只算一次。
  工具调用和回执分别记录发起时间、等待响应头的耗时、状态和请求标识。
  收到响应头前超时，保留该次尝试，状态和标识为空。回执不得沿用首次调用的标识。
  缺少请求标识时按账号和完成时间去重。
  手动试验不参与糖果扣分。明确答错和异常互斥。
  手动和自动探活的 HTTP 错误都需核对网关证据。
  平台拦截、路由失败和无法归因的错误不触发连续失败。
  多批探活中，余额不足而未发出的题单独统计。
  若其他批次有成功请求，整轮标为部分成功。
- 失败题按专用组和请求标识核对网关记录。已选同一账号的上游 HTTP 故障、
  上游余额不足和有连接错误证据的上游链路故障计异常。
  链路故障只表示本次访问失败，不能据此断定服务商内部故障。
  评分表分别列出域名解析失败、访问超时和其他连接失败。
  工具调用、题号和回执异常按题显示原因。只显示已定义的分类，不展示回复或错误原文。
  同组同账号正常落账后未按要求调用工具、载荷无效或回执不匹配计协议异常。
- 未分配到上游的探活钱包不足、路由失败以及缺少证据的超时等分别显示在未计分项。
  “平台探活余额不足 4 次”表示平台探活账号有四道题因余额或额度不足被拦截。
  首次发题、回执都可能被拦截。无余额或额度证据时只标“平台计费异常”。
  这些记录不挤占五题窗口，不算通过，也不触发连续失败。
  展示从最新记录回溯至第五道计分题或保留期边界，未计分次数可能超过五次。
- 专项扣分为 60 ×（答错次数 + 异常次数）÷ max(3, 计分次数)。
  例如五次中四次异常、一次通过，扣 48 分，提档通过次数为一。
  账号分最低为零。Codex 动态排序从独立计算的综合分扣同样的分值一次。
  candy 字段提供计分尝试数（valid）、答错数（wrong）、异常数（abnormal）、扣分和原始分。固定优先级保持原规则。

- 题目数字取自[公开糖果题](https://github.com/haowang02/codex-candy-eval/blob/55905f38b5e20ef73eae6796f4eda7857fe26dbc/codex_candy_eval.py#L19-L29)。
  答案为 21。每次只换挑战编号和回执。格式示例使用无关编号和数值，避免泄题。

### 自动指纹与糖果题双评分

- 用 `config idle-probes --file <json>` 预览，核对后加 `--confirm`。
  例 `{"codex":{"fingerprintBatchSize":2,"fingerprintThresholdPercent":95}}`。
  批量为每轮就绪账号中的前 N 个，决定可采集范围。设 0 同时停止采集和扣分。
  只对自动糖果题生效。模型按 `models` 顺序匹配，优先选择有独立参考项的模型。
- 同一隔离账号、同一模型先跑糖果题，需要采集时再发送三条独立挑战。
  糖果题各步骤共用一次 `accountTimeoutMs`，每条指纹流分别从发送时按该值计时。
  每条指纹流同时受本轮剩余时间约束。用尽后不再发下一条，标记 `round_timeout`。
  按[指纹采集规格](../../../docs/specs/account-scoring.md#指纹采集与处置边界)构造请求，校验流式完成事件并逐条核对缓存用量。
  首条挑战完成后再复用缓存。账号并发大于二且糖果请求正常落账时后两条并行，否则串行。失败后停止追加请求。
  题目由 [Dubias SDK](https://github.com/Ikaleio/dubias) 生成，用锁定版本的本地参考库分析。
  历史 `requestEvidence[].fingerprint` 保存状态、请求标识、库版本和结果，不存回复正文。
  逐条记录发送顺序、耗时和失败原因。响应头前失败仍计请求，状态与缓存用量为空。
  同组不同请求的任一标识重复时不计分。按请求标识排除探活的用量缺口告警。
  指纹请求单独排除出可靠性样本。糖果答错仍可取得独立指纹。
  糖果请求返回 401、403、429、502 或 503 时，当轮跳过该账号的指纹请求，
  记录 `skipped_candy_http_<状态码>`、空请求列表和空置信度。下一轮正常选题。
  [HTTP 403](https://www.rfc-editor.org/rfc/rfc9110#section-15.5.4) 只能证明请求遭拒，不能据此判定封号。
- 只取三条完整回复校准后**所请求模型**的概率。样本缺失、未校准、超时和 HTTP 错误不判低分。
  在评分保留期内按账号取最新有效模型和参考库的最近五次去重结果。
  低于阈值的次数按[糖果题扣分公式](#codex-糖果题轮转和扣分)独立计算。
  评分表分开显示糖果题与指纹扣分，指纹列出低于阈值的次数和有效次数。
  账号分和动态排序分别从各自基分减去两项扣分。指纹不改变分组、启停和糖果通过次数。
- 发布与异常复测按[自动探活复盘清单](#自动探活复盘清单)核验。

### 指纹风险分档抽检

- 只调整 Codex 自动糖果题后的指纹频率。保留普通轮转、热门席位、恢复席位和轮次预算。
  不影响手动探活、IQ Test 鹈鹕绘图、指纹、重试或补采。
  用 `config idle-probes` 写入 owning YAML，先预览，确认后加 `--confirm`。
  例 `{"codex":{"fingerprintHotEvery":5,"fingerprintStableEvery":10}}`。
  两项一起设置，要求已启用热门检测。两项均为 1 恢复每轮采集。未设置沿用原批量策略。
- 按账号实际参加的自动糖果题计轮，取评分保留期内已持久化的去重结果。
  同次题目和回执只算一轮，重启不归零。不同模型的稳定记录不能合用。
  无历史、新接入、模型变更、最近一次指纹不完整或无效、历史读取失败时全测。
  恢复中的账号全测。保留期内曾有有效指纹低于阈值的账号默认全测，闲置例外见下。
  无历史低分时，最近连续通过且已落账的普通题不足 `candyMinimumPasses` 次时全测。
  这里的全测指每次入选均安排一组指纹，不改变排名或调度资格。
- 可为历史低分的普通轮转账号设置闲置复测间隔。
  用上面的配置入口写入 `{"codex":{"fingerprintIdleWindowSeconds":86400,"fingerprintIdleIntervalSeconds":3600}}`。
  前者是无业务用量的回看窗口，后者是指纹复测间隔。间隔为 0 或未设置时取消例外。
  热门检测关闭、未启用分档或两档都设为 1 时，闲置例外不生效。
  - 用[热门检测](#热门账号加密检测与恢复)相同的跨组业务用量口径。
    近 24 小时有任一业务请求、热门席位或恢复中均不降频。
    普通题照常发送。最近一次有效指纹必须来自同一模型、已落账且通过的普通题。
    此后的普通题须全部通过、已落账且仅因计划而没有指纹。
  - 从该组指纹完成时间算起，未满 60 分钟可跳过指纹，到期后下次入选即复测。
    跳过不重置时间。时间缺失、来自未来、证据无效或本轮普通题异常时按原规则安排。
    只对可确认的闲置生效，不改变手动探活、业务调度资格和评分阈值。
  - 闲置分档以 `idle_previous_low` 标记，`every` 为空。
    记录窗口与间隔秒数、上次完成时间和本轮是否安排。复盘时分别统计到期和跳过。
- 达到稳定条件后，热门席位或业务请求数达到热门门槛的账号每 5 轮采一次。
  最近 5 题连续通过且当前低流量的账号每 10 轮采一次。
  其余稳定账号按较短间隔采集。自上次有效指纹起计，换档不重置计数。
  当轮糖果答错、协议异常、未落账等立即追加完整一组，不重复发送。
  拒绝、限流、不可用及超时仍遵循[原停止条件](#自动指纹与糖果题双评分)。
- 轮次证据 `fingerprintSampling` 记录原因、适用间隔、距上次有效指纹的轮数和是否安排。
  计划跳过不制造指纹结果，不算缺样或质量失败，不参与恢复通过计数。
  [复盘](#自动探活复盘清单)区分计划跳过、已安排未发送、发送失败与有效评分。
  成本以用户用量的供应商价为准。日均 20 元为优化目标，不能以耗尽预算为由停测。

### 热门账号加密检测与恢复

- 仅 Codex 自动糖果题启用，保留全员采集资格和原轮次预算，按[风险分档](#指纹风险分档抽检)决定是否采集。
  用 `config idle-probes --file <策略.json>` 预览，确认后加 `--confirm`。
  配置示例为
  `{"codex":{"hotAccountWindowSeconds":900,"hotAccountMinimumRequests":3,"hotAccountProbeSlots":2,"hotAccountRecoverySlots":1,"hotAccountRecoveryPasses":2}}`。
  将 `hotAccountProbeSlots` 设为 0 可退回普通轮转和原有双评分。
- 以上例为准，按账号汇总近 15 分钟跨组用量，同一请求只计一次，
  排除内部监控、专用探活组、探活用户、探活密钥与配置的中继密钥。
  每轮优先安排 1 个待恢复账号，即使已无业务量也可复测。
  再从其余至少 3 次请求的账号中选流量最高的 2 个，同量按轮转顺序选。
  空位回填普通轮转，账号不重复。恢复名单取最近的账号评分快照。
  快速调度生成计划后主动刷新评分，避免下一轮仍按降权前的快照选人。
  若刷新失败，保留已执行的结果并等待定期刷新。
- 热门席位出现同账号同组已落账的答错或协议异常，或完整有效的指纹低于阈值，
  该动态账号进入尾档。HTTP 错误、超时或缺样本本身不触发快速降权。
  不移组、不停调，不改固定优先级。尾档仍可能承接同档或回退流量。
- 自动轮次落库后在原优先级队列内重算全池，仅对本轮涉及的降权或恢复账号写回并回读。
  写回失败查计划和审计，后续常规调度重新计算，不补发探针。
  在评分保留窗口内按时间顺序重放去重结果。流量减少不解除降权。
  同模型、同参考库连续两次糖果与指纹均通过后解除，未知结果跳过，新质量失败清零。
  解除后仍须满足[糖果题提档](#糖果题提档)，不保证恢复到原名次。
- 发布和异常复查统一走[热门探活自查](#热门探活自查)。

### 糖果题提档

- Codex 使用 `codex-candy` 时，自动重排和手动计划共用同一规则。
  以[糖果题评分窗口](#codex-糖果题轮转和扣分)内计分次数减去答错次数和异常次数，得到完整通过次数。
  只有答案、工具调用和回执都正确才算通过。按账号滚动统计，无须连续，不累计过期样本。
- `operations.upstreamSchedulingV2.scopes.codex.candyMinimumPasses` 为 2 到 5 的整数。
  通过 `config idle-probes --file <策略.json>` 预览，再加 `--confirm` 写入 owning YAML。
  示例为 `{"codex":{"mode":"codex-candy","candyMinimumPasses":3}}`。应用后按[调度发布复验](#调度发布复验)核对。
- 未达标的动态账号使用 `maximumPriority`。之前已提档的账号在重排时也回到尾档。
  这类账号不参与成本归一化、探索、暖启动或前排排名。达到门槛且已解除热门降权后，按现有分数重新排名。
  不改变调度开关、模型匹配、固定优先级或其他作用域。同档竞争仍可能收到业务请求。
- 首次创建、加入 Codex 排序范围、手动恢复和同钱包充值恢复时，
  在同一笔原生写入中设置尾档优先级。无需等到自动重排，不为提档主动发题。
  CLI 预览和网页使用同一份配置，服务端执行时重新判定。
  通用初始优先级和 `--priority` 均不能覆盖这项规则。
  重复提交已启用账号保留原排名，临时切号冷却结束仍按原规则恢复。
- 回读时先核对本批身份、分组和启用状态，再核对原生优先级。
  恢复结果的 `tailAccountIds` 表示本批按尾档恢复的账号。
  `unchanged` 表示已启用且无需写入的数量。
  故障停调另查鉴权、权限、余额和供应商状态，不能按样本不足批量清错。
- 批次核对与单账号异常下钻见[调度发布复验](#调度发布复验)。
- 调度页「探活题」在未通过数和计分题数右侧显示有效通过进度。达标只代表满足通过次数。
  手机在可用账号的优先级下方同步显示进度，停调和不可用提示优先。
  数字来自评分时刻的快照，不为打开页面额外查询调度计划。复核实际写入按上一条执行。
  新增账号字段要核对完整快照、网页精简响应、首屏内嵌数据和实际表格行。
  仅看页首规则无法确认逐账号字段已经送达。

### 自动探活复盘清单

在 Api2Business 根目录只读执行。默认最近 30 分钟，`--window-minutes` 支持 1 到 1440 分钟。
复盘已知时段时用 `--since` 和 `--until` 取代分钟数，时间必须带时区，最长 24 小时。
只传起点则查到当前。观察过程中复用同一起点，按轮次 ID 判断进展，不能累加重叠的窗口。
命令只读已经落库的轮次，提前查询不能替代持续观察。
修复后继续观察，分版本保留修复前后的失败和恢复证据。

```bash
bun skills/api2business/scripts/api2business-cli.ts accounts idle-probe review \
  --scope codex --summary --over-api https://api2business.hwpod.com --json
```

- [ ] 确认[指纹采集与处置边界](../../../docs/specs/account-scoring.md#指纹采集与处置边界)。
  摘要直接读覆盖、分页历史和适用的当前计划，跳过整页评分快照。
  `issueCount` 统计问题轮次，只展示最近三项并截短错误。查明细时去掉 `--summary`。
- [ ] `wallet` 按自动轮次统计检查成功、检查失败、补款和无记录次数。
  无候选或旧记录无余额数据时归入 unknown。补款可与检查成功同时出现。
  `minimumBeforeUsd` 来自回读，`latest` 为最近一条有检查记录的轮次。
  `failureStages` 分列工具调用、回执和未知阶段的失败，不据阶段推断责任。
- [ ] 核对 `fingerprint`。每组对应一次轮内指纹记录，`attempted` 为发过请求的组数，
  `unsent` 为未发请求，`withoutFingerprint` 为排除计划跳过后没有指纹记录的糖果题。
  `sampling` 单列安排数、计划跳过数和分档原因。
  `attemptedAccounts` 和 `scoredAccounts` 分别按实际发送和取得有效分数的账号去重。
  `low` 按当前配置阈值复算，阈值缺失时为 null。按 `reasons` 区分跳过、拒绝、超时和不可判分。
  关注 `roundsWithoutScores`，有探活轮次不代表已取得指纹。
- [ ] `requests` 含响应头前失败，逐条核对 `cache.hit/miss/unknown` 与读取的 token。
  `invalidAccountIds` 标记发送配置异常或证据不完整的账号。只查异常记录，避免为核验重新发题。
- [ ] `penalties.checked` 仅计有排序分的计划行。核对 `mismatches` 和计划生成时间。
  异常时查计划的基分、两项扣分和最终分。窗口统计不替代[正式双评分](#自动指纹与糖果题双评分)。
  需要写回证据时再做[调度发布复验](#调度发布复验)。

1. 先核对业务分组归属。UltraFast 随 Codex 查询，不另建作用域。
   按轮次开始时间取左闭右开窗口，只统计自动轮次。核对 statuses、modes 和 reasons。
   轮次 partial 时逐项区分答错、格式异常、回执失败和 HTTP 错误。
2. 对照当前应测名单。历史复盘的网关覆盖仍为查询时点往前相同时长，向上取整到分钟。
   missing 表示窗口内缺自动题证据，modelSkipped 表示模型不匹配。
   coverage.missingAccountIds 表示网关缺少可归属的探活记录，两者分别核对。
   覆盖接口发现缺口时保留名单，不能把有缺口的有效查询判为读取失败。
   先看高分未测账号的模型、绑定、启停和轮转记录。暂停原因及恢复授权另查，不能凭高分解禁。
   observed 只说明见到题证据。零轮次或没有合格账号时不报全覆盖。
3. 完整输出按账号 ID 和上游 URL 核对。attempts 和 candyWrong 属于观察窗口。
   candy、score 和 priority 来自 snapshotAt 对应快照。页面从左到右先看评分、优先级和账号，
   再看探活题的未通过次数与尝试总数。无样本与全部通过分开显示。桌面和手机都核对首屏顺序。
   页面按未通过比例排序，单列答错数、异常数和扣分。提档与扣分共用最近五次尝试。
4. 高分处于尾档时，对齐优先级计划的排序分、固定规则、候选排名、最近自动写入和回读时间。
   Codex 的 promotion 给出计划时点、门槛、待积累数和待回尾档的账号。
   每个账号的 candyPromotion 取自线上计划，不能用 30 分钟复盘次数替代[正式提档窗口](#糖果题提档)。
   快照只证明当前值。需要证明变化时对比切换前后记录，不能从单个优先级反推扣分。
5. ok 表示所查证据与扣分核对结果，不保证上游可用。完整模式另验快照新鲜度。
   分页中断、扣分不符或尝试数超过题证据数时，保留已读结果并退出非零。
   先读 coverageError、snapshotError、cacheError、snapshotErrors、historyError、planError 和 issues。
   只下钻异常轮次，不重跑探针。覆盖请求失败时只展示已有题证据，不生成漏测名单。
   如果探活已执行但保存未确认，沿原 operationId 查证。只有连接中断会自动重试原记录一次。
   重试不重新发题，也不补写零尝试记录。执行和保存同时失败时，保留两项脱敏原因。
   历史分页超时保留已读证据。historySource 为 partial-snapshot 时只取到快照首页，
   未看到的账号标 history_unavailable，不能按漏测或全覆盖报告。
   换题成本见[探活成本](../../../docs/specs/operational-observability.md#探活成本)。

## 配置收口与事故复盘

- Claude 兼容层返回 HTTP `400` 时，按上游响应正文匹配专用模板：
  - `请求参数或格式不正确` 或完整英文短语
    `The request could not be processed. Please check the request parameters.`
    命中后短暂冷却 3 分钟并切换账号。
  - 不扩展为泛化 `invalid_request_error`，不因 Claude 证据向 Codex 或 Grok 复制规则。
  - 同一短语在其他平台有独立证据时，由对应平台模板单独声明。
  - 这类通用拒绝没有指出具体参数；规则命中不证明客户参数错误，
    也不证明切换供应商能处理原请求。
- 修改独立模板文件后，先确认 API 输出新的 `config-hot-reload` 证据。
  - 单账号试点只能作为中间验证，不能作为模板更新完成的依据。
  - 最终应用范围和验收统一见[切号模板同平台全量同步](#切号模板同平台全量同步)。
- HTTP 运行面必须使用 `--over-api <absolute-http(s)-URL>`。
  - URL 必须匹配 `config/api2business.yaml` 声明的唯一 HTTP target。
  - 禁止无值、布尔开关、别名和隐式回退；回执核对 `canonicalUrl`。
  - 完整入口与续查规则见 [项目技能](../SKILL.md#运行面与排队诊断)。
- 这套顺序适用于模板、模型同步和探活等账号写入：单账号试点、workflow 终态、原生单账号回读、
  再扩大范围。详细模板算法和字段仍只维护在本文，跨仓库入口只保留链接。

## 切号模板同平台全量同步

- 平台模板规则新增或修订后，必须覆盖该平台全部未删除的 API-key 上游。
  - Codex 模板对应 `platform=openai`；Claude 模板对应 `platform=anthropic`；Grok 模板对应 `platform=grok`。
  - DeepSeek、OpenCode 与 Gemini 分别对应 `platform=deepseek`、`platform=opencode_go` 与 `platform=gemini`。
  - 不能只修报错账号、试点账号、同一供应商或某个分组。
  - 不能按当前启用、可调度、余额或近期是否报错缩小范围。
  - 非 API-key 账号不属于上游管理范围，不参与本操作。
- 每个平台使用自己的模板；禁止把 Codex 或 Claude 模板套到 Grok。
  - Grok 规则只来自 `config/failover-templates/grok.yaml`。
  - 多个平台同时更新时，分别选择全量账号、提交作业并核验，不能混成同一模板。
- 命中 `operations.upstreamManagement.convertedApiKeyPolicy` 的转接 API-key 上游是平台模板例外。
  - 匹配条件、池模式、临时调度和全部写入/回读合同唯一见
    [转接 API-key 上游策略](../../../docs/specs/upstream-management.md#转接-api-key-上游策略)。
  - 本参考不按账号名、供应商历史或“CommandCode/OpenCode”名称另造规则。
- 执行入口见[项目技能](../SKILL.md#领域操作)。
  - 通过排队 broker 按平台与账号类型取得完整 ID 集合，不依赖列表首页或 owning 分组过滤。
  - 常规巡检先运行 `upstreams template --check --over-api <absolute-http(s)-URL>`；
    该入口只读比较完整运行态与 owning YAML，不提交写入作业。
  - 用完整集合传入 `upstreams template --accounts`，先查看计划，再确认提交。
  - 单次 `--accounts` 最多接受 100 个稳定 ID；平台账号超过 100 个时，按稳定 ID 排序分批，
    每批分别预览、确认并追原 workflow 终态。各批目标并集必须等于该平台完整集合，
    不能因 CLI 上限漏掉尾部账号。
  - 未声明平台的全池模板命令会处理多个平台，不用于单平台更新。
  - 缺少 `base_url` 等必要配置的账号必须明确列出并补齐，不能让过滤后的数量冒充全量。
- 验收必须覆盖完整目标集合。
  - 原 workflow 达到终态，`targetCount`、`appliedCount`、`verifiedCount` 与目标数一致。
  - `failedCount=0`、`misalignedCount=0`，且 applied/verified ID 集合与查询结果一致。
  - 再通过无缓存排队回读核对各账号的状态码、精确关键词及冷却时长。
  - 复查目标集合没有遗漏，并确认其他平台的模板配置未变。
- 仅给新建账号套用未变更的现有模板时，可只传该账号 ID。
  - 这是新账号初始化，不适用于平台模板规则更新。

## 按源组批量增删成员

从仓库根预览。第一条把混池成员加入保不降智组，第二条从保不降智组移出 UltraFast 成员。
两条命令独立使用。

```bash
bun skills/api2business/scripts/api2business-cli.ts upstreams group-sync \
  --source-group 混池 --target-group 保不降智 --mode add \
  --over-api https://api2business.hwpod.com
bun skills/api2business/scripts/api2business-cli.ts upstreams group-sync \
  --source-group UltraFast --target-group 保不降智 --mode remove \
  --over-api https://api2business.hwpod.com
```

- 从排队查询读取当前有效业务组，排除已删除组、私有探活前缀和含 `probe-` 的组。
  用实时 ID、全名或唯一名称片段。口语「UF」对应 UltraFast，「保智商」对应保不降智，
  「混池」按同名片段查，「自用」核对全名。重名时用平台或 ID 消歧。
  无法确定时再询问，不新建组，不从静态选项或评分候选推导成员。
- 单账号 `upstreams update --groups` 会替换整张绑定表，须包含原有私有探活组。
  批量命令逐账号计算完整绑定并复用该更新，沿用平台模板和[首次入池优先级](#糖果题提档)。
  后续批次提交前重读绑定。避免同时改同一账号，整批操作没有事务回滚。

### 分组操作自查

- [ ] 核对源组、目标组、方向及 `sourceCount`、`overlapBefore`、`changeCount`。
  计算全员时包含暂停和异常账号，不额外恢复。非 API-key 等不适用账号单列。
  同时有成本排除要求时先查交集，若同一账号必须同时加入和排除，先明确优先级。
- [ ] 无变更且无失败就结束。否则核对计划后追加 `--confirm`，命令自动等候并回读。
  需要全部变更及作业 ID 时在本次执行附加 `--json`。不逐号拼接替换列表。
- [ ] 验收要求 `ok=true`、`remainingCount=0`。新增时交集覆盖源组，移除时交集为零。
  不要求目标组总数等于源组人数。糖果题结果用于评分，分组本身不能证明答题通过。
- [ ] 部分失败时按账号和阶段看 `failures`。已有作业先按 `next` 追原 ID，
  未拿到作业 ID 时保留 `operationId`，核对实际绑定。重新预览，只补剩余差集。
  已成功账号不重放。未另行要求时不建立持续同步规则。

## 创建、分组与切号

- 上游创建、调整、充值、额度查询和评分统一使用 Api2Business CLI 或 API。
- 新增 API-key 上游默认直连；`operations.upstreamManagement.proxyId: 0` 表示不绑定账号级
  Proxy。该设置只影响账号到供应商的代理绑定，不改变 host-Docker 或公网 edge 的出网代理。
- 新增上游的费率处理：
  - CLI 的 `upstreams create` 默认不要求 `--rate`；
  - 创建所需占位费率只读取 owning YAML 的 `operations.upstreamManagement.createBootstrapRateCnyPerApiUsd`；
  - worker 在账号落库后自动探测额度和有效倍率，并同步最终费率；
  - 创建时未指定成本且探测不到有效倍率时，使用 owning YAML 的
    `operations.upstreamManagement.unprobedFallbackRateCnyPerApiUsd`，默认值为 `0.1`；
  - 用户显式指定成本时，探测失败保留用户指定值，不使用回退费率；
  - 同步成功必须以排队数据库写后回读一致为准，禁止只凭管理 API 成功响应判定；
  - 探测失败不得把创建标为失败，必须返回 warning，并按上述规则落费率后由后续采样重试；
  - 用户显式传入 `--rate` 时，该值也只作为探测前的临时值。
  - 比例先核对方向和单位。例如 1 元购买 5 钱包美元，钱包汇率为 0.2 元/美元。
    区分钱包汇率、上游实测倍率和下游售价。只加账号不记充值。
- 供应商钱包有独立兑换比例时，先用本地 `config economics --file <JSON>` 预览，
  再加 `--confirm`。文件只写 `{"walletCnyPerApiUsd":{"https://vendor.example":0.2}}`。
  汇率为人民币金额除以钱包美元额度，同一钱包的账号共用。该操作不记充值，不需要重启。
  用 `upstreams usage --accounts <ID>` 触发采样，再用 `upstreams list --search <域名>` 核对
  最终人民币成本等于钱包汇率乘以实测倍率。两个业务命令均需带 `--over-api <绝对 URL>`。
- 新增上游的性能路径：
  - API-key 账号创建使用 Sub2API 原生 `/admin/accounts/batch`；
  - 创建后的分组、Proxy、并发、优先级和切号模板使用一次 `/admin/accounts/bulk-update`；
  - 写后校验通过排队单连接数据库合并读取，禁止为每个字段分别查询；
  - 同一规范化 URL 与后缀的账号身份不依赖临时费率，重试不得因倍率已同步而重复创建；
  - 已启用探活作用域已有持久化且 ready 的私有绑定直接复用，恢复任务不得重复创建或完整
    校验探活资源；
  - URL、后缀、分组、Proxy、并发和探活绑定均已对齐的恢复请求走幂等快速返回，不重复 mutation、探测或缓存写入；
- 上游模型同步的写入边界：
  - `POST /admin/accounts/:id/models/sync-upstream` 只读取该账号上游的 `/v1/models`，本身不持久化映射；
  - 读取成功后，只能调用 Sub2API 原生 `POST /admin/accounts/bulk-update`，提交
    `{account_ids:[id], credentials:{model_mapping:<同名映射>}}`；
  - `bulk-update` 通过 JSONB 顶层合并，只替换 `model_mapping`，保留 `base_url`、API key/token、
    header、池模式及其他账号列；
  - 禁止用 `PUT /admin/accounts/:id` 提交不完整 credentials。该路径只对敏感键做保留，
    会删除未随请求提交的非敏感字段，曾导致自定义上游 `base_url` 回退到平台默认地址；
  - 每个账号先完成读取，再独立执行一次 bulk merge；空模型、读取失败或写入失败立即停止该账号，
    不清空旧映射；多账号 `upstreams models sync` 继续处理其余账号，并在 `failures` 中保留
    脱敏后的账号级错误，不能因一个账号失败而静默跳过同批其他账号；
  - 完成后用单账号原生读取核对 `base_url`、key 存在状态、平台和映射；不得用整组截图代替回读。
- V2 模型同步按作用域独立运行：
  - 只读计划、手动执行和历史分别使用
    `GET /api/v2/upstream-scheduling/model-sync/plan`、
    `POST /api/v2/upstream-scheduling/model-sync/run` 和
    `GET /api/v2/upstream-scheduling/model-sync`；CLI 对应
    `upstream-scheduling-v2 model-sync plan|run|history`。
  - `operations.upstreamSchedulingV2.modelSync.batchSize` 限制每批账号数，
    `intervalSeconds` 从上一批完成后开始计时；自动执行只认目标作用域的
    `features.modelSyncAutomation`，不读取或修改其他作用域开关。
  - 每批写入一个轮次主记录和每账号明细。单账号读取、同步或核对失败只记录该账号，
    继续处理同批其他账号；轮次以 `succeeded`、`partial` 或 `failed` 反映真实结果。
  - 选择游标和批次结果都按作用域持久化，手动单账号试点必须先用 `plan` 核对，
    再带 `--confirm` 执行；自动批次不得绕过同一原生单账号安全边界。

### 模型同步平台禁令与别名收敛

- 自动同步平台禁令和模型别名只来自 owning YAML 的
  `operations.upstreamSchedulingV2.modelSyncPolicy`；代码不得另写平台黑名单或别名表。

  ```yaml
  modelSyncPolicy:
    automaticDisabledPlatforms: [ deepseek, opencode_go, command_code ]
    canonicalModels:
      deepseek-v4.1-flash:
        # 仅近 7 天仍有旧名真实流量时声明；到期后手动同步会移除别名键。
        retainAliasesUntil: 2026-11-26T00:00:00Z
        aliases:
          - DeepSeek-V4.1-Flash-1017
          - DeepSeek-V4.1-Flash
          - deepseek-v4.1-flash-1017
  ```

- DeepSeek、OpenCode 和 CommandCode 的 `modelSyncAutomation` 必须保持关闭。
  - 作用域平台命中 `automaticDisabledPlatforms` 且自动开关为真时，`config validate` 直接失败。

### 恢复 OpenCode / CommandCode 作用域

- `opencode` 使用 `opencode_go` 平台和业务分组 `191`；`commandcode` 使用 `command_code`
  平台和业务分组 `193`。两者只恢复探活和优先级自动化，`modelSyncAutomation` 仍保持 `false`。
- 两个作用域都必须显式声明 `idleProbeCacheMode: full`，并同时满足
  `features.idleProbe=true` 和 `features.priorityAutomation=true`。
  - `full` 表示探活必须携带完整固定缓存前缀，不允许被账号或平台的成本启发式降为 `compact`。
  - 冷前缀、`compact` 前缀或没有缓存证据的轮次不得进入优先级自动化依据。
- Go worker 必须按 owning YAML 为所有 `features.idleProbe=true` 的作用域注册周期探活，
  不得再按平台白名单排除 `opencode_go`、`command_code`，也不得按作用域名硬编码禁用。
- 恢复顺序固定为：更新规格 → 开启配置 → 部署 worker/API → 手动探活核对
  `requestEvidence.cacheMode=full` → 打开或确认优先级自动化。
  - TypeScript worker 和 L1 实际使用的 Go worker 都从同一 YAML 读取禁用平台清单。
  - 两者在 Temporal 计划创建、自动轮次和只读 plan 再做一次防御性判断；即使绕过配置校验，
    也不得启动或保留自动同步。
  - Go worker 的启动和周期计划巡检会终止禁用平台的旧 `model-sync` 工作流；
    重建 L1 后必须用 Temporal 计划状态确认旧 DeepSeek、OpenCode 计划不再运行。
  - 缺少 `modelSyncPolicy` 时只允许自动同步全部关闭的旧配置；任作用域开启自动同步即失败。
  - CommandCode 当前没有作用域时，不为关闭自动同步而新增作用域；未来新增作用域自动受同一校验约束。
- 禁止自动同步不等于禁止手动同步。
  - 手动同步先用 `upstream-scheduling-v2 model-sync plan` 或 `upstreams models sync` 无确认模式核对账号。
  - 再带 `--confirm` 执行，等待终态，并用 Sub2API 原生单账号回读映射和非映射字段。
  - 单账号试点通过后才扩大账号范围；不把 HTTP 受理或任务提交当成同步完成。
- 写回 `model_mapping` 前按政策归一化模型族：

  | 上游实际模型 | 映射键 | 映射值选择 |
  | --- | --- | --- |
  | `deepseek-v4.1-flash` | `deepseek-v4.1-flash` | 使用该实际 ID |
  | `deepseek/deepseek-v4.1-flash` | `deepseek-v4.1-flash` | CommandCode 等有前缀上游使用该带前缀 ID |
  | `DeepSeek-V4.1-Flash` | `deepseek-v4.1-flash` | 优先 canonical；无 canonical 时才使用真实 1017 变体 |
  | `DeepSeek-V4.1-Flash-1017` | `deepseek-v4.1-flash` | 优先 canonical；不存在时使用该实际 ID |
  | `deepseek-v4.1-flash-1017` | `deepseek-v4.1-flash` | 优先 canonical；不存在时使用该实际 ID |

- 默认情况下三个 alias 不得再作为独立 `model_mapping` 键出现。
  - 写后校验必须比较完整期望映射，不能继续假设 `persisted[model] === model`。
  - 归一化按相同上游模型列表重复执行必须得到相同结果。
  - `base_url`、API key/token、header、分组、并发、优先级和账号状态不得变化。
- 最近 7 天有真实请求使用旧变体名时，可临时保留 alias，但有两项硬性要求：
  - 在 `canonicalModels.<canonical>.retainAliasesUntil` 声明带时区的 ISO-8601 到期时间；
    该字段是唯一过渡开关，缺省时不保留 alias。
  - 保留期间每个 alias 都必须指向与该 canonical 键相同的实际上游值，不得保留旧值。
  - 到期后的下一次手动同步必须只写 canonical 键，并回读确认别名键消失。
  - 移除时间、影响范围和旧名流量证据写入 TaskTree 或执行记录，不能只留在聊天。
  - 任何情况下都不得恢复自动同步。
- `upstreams model-alias` 只新增或改写 alias 键的落点；canonical 键已存在时再指向自身会返回
  `already maps to itself; refusing a no-op write`，此时不要改用其他写入口硬改，应先用
  `upstream-scheduling-v2 model-sync run --scope <scope> --accounts <id> --confirm` 采纳上游真实模型名，
  再回读确认 alias 与 canonical 一致。
- 别名写入后 `reads query` 的 broker 回读可能落后于主库：写回执的 `previousTarget`、同步 history
  与回读不一致时，至少等待 60 秒再读，并以“写回执 + 同步终态 + 稍后回读”三者一致作为完成证据；
  不得根据一次滞后回读重复写入或判定修复失败。
- 防复活检查至少覆盖：配置三平台拒绝、OpenAI 允许、缺策略时不静默开放、worker 只启动允许平台、
  别名归一化、CommandCode 前缀、仅 1017 例外、幂等和非映射字段不变。
- 作用域筛选与账号写入必须分离：
  - `eligibleGroupIds` 只决定评分、探活或优先级计划的候选范围，不得直接作为账号分组写入参数。
  - 任何账号分组 mutation 都必须使用已经回读并明确命名的 `bindingGroupIds`；作用域探活没有业务分组时显式传空数组，不能从候选白名单推导分组。
  - 写入前后都按单账号核对平台、`base_url`、分组、模型映射和 Secret presence；单账号失败只终止该账号，不能把整组账号改成默认平台或默认地址。
  - 这条边界同时适用于创建、模板、模型同步、探活隔离和恢复；新增字段时必须补对应类型检查与回归测试。
- 新增上游的收口顺序只见 [新上游初始化](#新上游初始化)。
- 同一充值 `base_url` 的多 Key 充值只提交一次 `upstreams recharge --base-url <https-url>`；
  - CLI 自动分页解析该站点全部 API-key 账号，并选择一个账本锚点。
  - 钱包账号列表只用于恢复范围，不重复记账。
- 余额读取的跨 host 钱包身份与 `walletKey` 规则见 [额度监控](quota-monitoring.md)。
- 同一规范化 `base_url` 视为同一充值钱包；充值恢复只按该地址选择账号，不因余额读取的
  `walletKey` 别名扩大写入范围。Codex、Claude 与 Grok 的余额可以共享，但账号恢复和
  充值写入仍必须按充值地址与显式账号范围执行。
- 充值完成后，批量恢复该规范化 URL 下状态异常或不可调度的账号，写入 `status=active` 和 `schedulable=true`。
  [上游亏损停调](../../../docs/specs/operational-observability.md#上游亏损与恢复评估)
  的账号在自动恢复时跳过，回执列出 `marginHeldAccountIds`。
  同钱包其他账号照常恢复，锚点为停调账号时仍可记账和核验。
  临时断流结束也跳过这些账号。人工显式恢复仍可用，后续按实际窗口重新评估。
  按[糖果题提档](#糖果题提档)区分需设置尾档与保留优先级的账号。
  每种写入内容只调用一次 Sub2API 原生 `/admin/accounts/bulk-update`。
  逐批核对回执，排队回读同钱包恢复目标。部分失败保留记账结果和账号原因。
  只重试未确认项，不为补验重复充值。
- 充值 mutation 仍然是 fire-and-forget；CLI 提交后只做一次有界的 workflow/status 与钱包账号快照读取，不等待 worker 完成。
- CLI 的 `recharge-status` 使用原 workflow ID 比较记账 mutation、`entryId`、`operationId`、充值金额、锚点账号累计充值/笔数、状态、可调度性和共享钱包账号集合。
- `snapshot_mismatch` 只表示充值作业已完成但读模型仍是旧快照或出现字段不一致，不应据此判定充值失败；继续查询原 workflow 即可。
- mutation 请求超时后只能复用原 `--idempotency-key` 重试；状态查询只复用原 workflow ID，禁止以新 key 再提交。
- CLI 提交传输异常时保留并回显本次幂等键，明确标记结果未知；不得把该异常解释为充值未发生。
- API key 只通过标准输入或受控请求传入，不进入 argv、日志和账本。
- 作业输出里出现的 key 材料先脱敏，再保留日志或交付文本。
- 新增账号时将用户指定的业务组全部传给 `--groups`。
  实时组名解析和已有账号的变更见[按源组批量增删成员](#按源组批量增删成员)。
  owning YAML 的 `groupIds` 只参与隔离并集，不代替创建参数。
- 切号模板匹配边界：
  - 原生能力：
    - 只有 `error_code + keywords + duration_minutes`；
    - 匹配方式是同状态码下的响应体包含关系；
    - 不支持端点、错误阶段或排除条件。
  - 关键词规则：
    - 保留既有切号模板关键词，模板同步不得因为本地校验而静默删词；
    - 上游无法提供预期模型能力时允许切号。
      - Codex 的 `gpt-6.1-sol` 属于预期能力。
      - HTTP 404 的标准模型不存在短语由 Codex 专用模板声明。
      - 全局分组路由失败没有选中账号，不进入账号模板。
    - 同状态码的精确规则放在通用规则之前；原生按声明顺序触发冷却。
    - 正文已含 `upstream_error` 时，原有通用规则可能已经覆盖；新增精确规则的作用可以是
      区分冷却时长，不能仅凭未观测切号断言旧模板漏配。
  - 模型错误：
    - `selected model is at capacity` 表示模型或容量临时异常，可以切号；
    - 已选上游返回 `404 model_not_found`、`model not found` 或模型无可用渠道时，
      按 Codex 模板冷却当前账号 3 分钟，并尝试其他候选。
    - Claude 供应商兼容层已确认返回 HTTP `400` 且正文包含完整短语
      `请求参数或格式不正确` 时，Claude 专用模板按 3 分钟短暂冷却当前 API-key 并切换；
      不把泛化的 `invalid_request_error` 或其他参数错误加入模板，避免客户请求本身有误时
      扩散到整个账号池。
    - 仅当 `400` 正文包含 `unknown provider for model gpt-5.6-terra` 或
      `unknown provider for model gpt-5.6-sol` 或
      `unknown provider for model gpt-6.1-sol` 时，按当前上游能力不匹配切号。
      - 当前 API-key 账号冷却 3 分钟，再切换候选。
    - HTTP 400 的 Provider 不支持规则仍匹配完整模型短语。
      - 不泛化成所有 `unknown provider for model` 或参数错误。
    - Codex 上游返回 HTTP 400 且明确列出订阅共享支持的输入类型时，
      按模板中的英文前缀匹配，冷却当前 API-key 账号 3 分钟并切换候选。
      保留原始输入，不单独匹配 `invalid_request_error`、`input` 或改用 API key 的提示。
    - `400 No tool call found for function call output` 是用户明确选择的短暂切号例外：
      只匹配这条完整、稳定的上游短语，按 3 分钟冷却当前 API-key 账号；不得扩展为泛化的工具调用或 `invalid_request_error` 规则。
    - `401` 的 API key 认证失效可以进入模板，并进入较长的临时冷却；
    - 400/429/502/503/504 的并发、限流和瞬态网关短语必须同时满足对应状态码，避免把普通文本错误当成账号故障。
  - 网关错误：
    - `upstream request failed` 按既有状态码模板保留，不由 Api2Business 擅自删除。
    - `upstream request failed` 配不上 `upstream response failed`。
    - 流式 `response.failed` 由 Sub2API 网关内建判定，不读取这份切号模板。
    - 因此给模板增加正文短语，不能改变已经走到该事件的切号结果。
    - 「可用渠道不存在」和 `get_channel_failed` 是渠道选择结果。
    - 响应已经写给客户端，或转发日志只是 `upstream response failed` 且没有切号切换时，
      不把这两个短语写入模板。
    - 输出开始后的 HTTP/2 `stream error` 或 `stream read error` 同样不写入模板。
    - 这些判定不修改 Sub2API 源码、测试或网关。
    - 只把已确认的响应体精确短语加入对应状态码。
    - JSON 里的 `code` 字段不是自动关键词。
    - HTTP 400 不因为正文出现 `upstream_error` 就把该码加进 400 规则。
    - `upstream_error` 维持在既有的其他状态码规则里。
    - HTTP 400 返回包装层错误时：
      - `bad_response_status_code` 是 Sub2API 规范化后的错误码，不一定存在于用于模板匹配的上游原始正文；
      - 上游原始正文为 `openai_error` 时，视为包装层瞬态故障；
      - 使用不超过 3 分钟的短冷却；
      - `openai_error` 只允许用于 HTTP 400 规则，不得扩展到其他状态码。
      - 供应商返回 `ran out of room in the model's context window` 时允许切号；
        该短语只允许用于 HTTP 400 的 3 分钟短冷却。
      - 不使用宽泛的 `context window`、`context_length_exceeded` 或
        `maximum context length`，避免把请求本身确定性超长误判为账号故障。
    - `502` 的过载、容量、限流、余额故障以及未开始输出前的流断开统一使用不超过 3 分钟的短冷却；
      Claude 的 `upstream access forbidden` 明确表示上游权限或账号状态拒绝，使用 10 分钟冷却，
      不与普通瞬态 `502` 混用。
    - Gemini 已观测并确认的正文短语只用于对应状态码：
      - `404 Model <model> is not available` 使用 3 分钟冷却；
      - `429 RESOURCE_EXHAUSTED` 和 `Too many requests. Please retry later.` 使用 3 分钟冷却；
      - `502 error code: 502` 使用 3 分钟冷却；
      - `503 No available Gemini accounts: no available accounts` 使用 3 分钟冷却；
      - 这些短语不得跨状态码复用，也不得用系统日志事件 `gateway.failover_switch_account`
        代替上游响应正文。
    - 具体切号效果以 Sub2API 当前原生匹配语义和真实回读为准。
  - 切号处理决策：
    - 先用 `errors diagnose` 读取精确请求链，需要详情时再用 `errors inspect`。
    - 区分已观测切号、输出后抑制、客户端断开、成功记录关联和未观测切号。
    - `failover_event` 只能证明发生切号，不能证明自定义模板命中。
    - 没有切号事件、没有关联成功记录或上下游状态码不同，均不能证明模板漏配或候选耗尽。
    - 只有响应提交前未发生切号，且证据证明运行态缺少对应状态码或关键词时，才增强模板。
    - 模板增强只作用于 API-key 上游。
    - 先按文末「配置生效」确认持有规则的进程已加载新声明，再同步。
    - 模板变更必须执行[同平台全量同步](#切号模板同平台全量同步)。
    - 回读原 workflow 的 `verifiedCount`、`failedCount` 和 `misalignedCount`。
    - `verifiedCount` 只证明执行进程自校验。
    - 自校验通过后，仍用排队读取核对目标账号的状态码和精确短语。
    - 库存规则是配置加载后的 `error_code`、`keywords`、`duration_minutes` 和 `description`。
    - 比较时按对象键排序。
    - 未排序的字符串相等，或未经过加载器的 camelCase YAML，都会造成假性不一致。
    - 回读只取关键词是否存在，不查询 `api_key`，也不取出整份凭据。
    - `no available accounts` 必须先按错误阶段区分：`phase=routing` 且没有账号 ID 是全局
      选号失败，不走账号模板；`phase=upstream` 且已有账号 ID 时，表示该上游返回了同名错误，
      可以在对应平台模板的匹配状态码下短暂冷却当前账号并继续切号。
    - 模板已命中但全局候选仍耗尽时，应继续调查候选账号状态、模型支持、额度和调度容量，
      不通过扩大匹配范围掩盖候选池不足。证据不足时保持未知，也不把已提交的流式响应归因于模板漏配。
  - 数据口径：
    - `/models`、billing、failover 中间事件和其他非最终用户可见记录不作为模板匹配或评分输入；
    - 用户余额或预扣额度不足先按 Sub2API 的 `is_business_limited` 事实及统一余额关键词归类为
      `customer-billing`，保留在错误审计中但不计入账号失败率、切号失败率、TTFT 质量样本或池级综合分；
      这类错误没有账号归属时不得扣到任何账号；
    - 错误聚合与诊断按错误记录的实际请求分组筛选，默认排除内部 monitor 用户和
      `api2business-probe-*` 探活流量；
    - 最终错误仍由 Sub2API 运行面产生；
    - Api2Business 只负责模板声明、批量写入和回读校验。
- 调度先确定动态候选，Codex 额外遵循[糖果题提档](#糖果题提档)，再按质量和成本排序。
- 最终调度分只使用严格线性加权：
  - `S = wR*R + wL*L - wC*C + wE*E + wX*X + wB*B`；
  - 各输入先归一化到 `0–100`，成本 `C` 是线性扣分；
  - 禁止置信度乘总分、池分与账号分相乘、动态质量反馈和用综合分硬停账号。
- `R` 与 `L` 分别由 `reliabilityWeight`、`latencyWeight` 调度：
  - TTFT 以成功 usage 记录中的非空 `first_token_ms` 为证据；匹配到成功数值探活时，使用探活 `ttftMs` 覆盖该请求的采样值；
  - 只要存在至少一个有效 TTFT 样本，就计算并输出 `ttftP95Ms`，不用 `stream` 标志或固定最小样本数再次拦截；
  - 没有任何有效 TTFT 时，`L` 才使用 YAML `ttftPriorScore`，完整保留延迟权重与分母并输出 `latencyEvidence=prior`；
  - Api2Business 数值探活持续流式读取到终态，既校验最终答案，也记录首段可见正文时间；没有正文、错答、截断或缺失终态均不产生成功 TTFT；
  - 优先级计划对已观测的 `ttftP95Ms` 使用对应评分策略配置的
    `ttftFullScoreMs` 至 `ttftZeroScoreMs` 绝对边界线性扣分，低于最低边界扣 `0` 分，
    高于最高边界扣 `100` 分；缺少可信 TTFT 集合时回退全部可用 TTFT 样本；
  - 该扣分输出为 `latencyPenalty`，并通过 `latencyWeight` 作用于综合排序；缺少
    TTFT 时保留延迟 prior，不将缺失样本误判为低延迟；
  - 切号分别输出 `recoveredFailoverRate`、`unrecoveredFailoverRate` 和 `effectiveFailoverRate`；有效率为 `未恢复 + 0.25 × 已恢复`，再线性计入切号分。
- `E` 是独立证据分：请求样本量占 `50%`、TTFT 样本量占 `25%`、TTFT 覆盖率占 `25%`；只影响连续排序，不做可调度硬过滤。
- 优先使用探测成本；探测成本缺失时再使用手工成本。
- 可调度候选中某个账号缺少探测和手工成本时，只要同一候选集合存在有效成本，使用该集合的算术平均成本参加排序；计划行的 `costSource` 标为 `imputed-average`，不再因为缺成本直接落到 `topk-tail`。只有整组候选都没有成本证据时，才保留无成本证据的保守尾部处理。
- 成本维度采用扣分制：以本轮可调度账号的实际人民币成本范围做线性归一化，最低成本扣 `0` 分，最高成本扣 `100` 分，中间成本按比例扣分；`costWeight` 是扣分幅度，不使用负权重。
- 成本范围的锚点优先取当前可调度、具有成本数据且满足 `requiredConfidence` 的账号：
  - 该证据集缺失或成本全部相同时，回退所有当前可调度候选的成本区间。
  - 输出 `costNormalizationRange.evidenceSource`、`evidenceCount` 与 `fallbackReason`。
  - 只有所有候选成本确实相同时，成本扣分才统一为零。
- 成本范围不再使用 P10/P90 截断，避免 `0.15` 与 `0.2` 等不同成本被同时压成 `costScore=0`；高成本账号仍可因质量和延迟保持可调度，但不会因成本维度获得奖励。
- 成本采样口径：
  - 供应商 API-USD 产出分母使用 Sub2API `usage_logs.total_cost`，即标准 API 成本；
  - 调度和产出评分不得使用 `actual_cost` 作为 API-USD 产出分母。
  - 该字段的供应商实际支出折算规则只见 [额度监控](quota-monitoring.md)，不能在此复制第二套算法。
  - `effective_rate_multiplier` 是认证 API Key 的有效计费倍率，不是人民币汇率；人民币金额必须另乘共享钱包的 `CNY/API-USD` 换算率；
  - 钱包换算率缺少可信证据时必须保留 warning/未知状态，不得把用户扣费倍率或未经确认的倍率静默当作人民币换算率。
- 池级质量的数据完整度：
  - `scores pool-quality` 统计最近窗口内用户可见错误的账号归属总数、已归属数、未归属数和完整率；
  - 未归属错误只说明运行面归因数据不完整，禁止推断或扣分到任何单一账号；
  - 该指标不参与账号优先级计算，只用于核查错误归因与观测质量。
- 评分样本范围必须按层级区分：
  - V2 是当前上游调度的作用域权威，页面和接口统一使用
    `/api/v2/upstream-scheduling/*`，数据按作用域的 `platform`、账号 ID 和
    `eligibleGroupIds` 过滤。
  - V2 是唯一上游调度运行面。旧全局页面、工作流、写入 API、CLI 命令和配置字段已经
    删除；根路径和主导航只指向 V2，旧入口直接重定向或返回未找到，不保留迁移兼容层。
    配置加载会拒绝退役字段，避免旧调度重新启动。
  - V2 工作流按作用域独立运行。每个作用域的
    `scoreRead`、`planRead`、`planWrite`、`priorityAutomation`、`idleProbe` 和
    `upstreamWrite` 都只从 owning YAML 读取，代码不得替代开关。
  - 自定义作用域必须生成同名优先级 profile。
    - profile 的 `platform` 和 `eligibleGroupIds` 只取该作用域，不能复用同名平台的内置 profile。
    - 自动写入、历史记录和手工计划都只处理该 profile 的候选账号。
    - 平台评分边界从对应平台的 `scorePolicy` 读取。
    - scope 声明的 `priorityPlan` 是该作用域的唯一优先级策略来源；其 `platform` 和
      `eligibleGroupIds` 必须与 scope 完全一致。
    - 只有 scope 未声明 `priorityPlan` 时才兼容回退到平台基础策略，避免现存作用域被隐式改参。
  - UltraFast 是 Codex 下的业务分组，沿用账号专属探活绑定。
    评分、糖果题轮转和优先级统一由 Codex 负责。余额统计通过 ultraFastGroupIds 区分。
    初始化按平台和业务组匹配，未命中时保留账号配置，明确披露未覆盖，禁止推断同平台首个作用域。
    [周期巡检](../../../docs/specs/sub2api-patrol.md)分别核对探活、调度及钱包证据。
  - OpenCode Free 实验作用域要求一个上游账号唯一对应一个 Sub2API 账号。
    - 不得把聚合多个上游的私有池账号加入该作用域。
    - 单账号限流后由 Sub2API 在同一作用域的其余单账号中切换。
    - `opencode-free.accountCapacity` 必须为 1；使用
      `upstreams capacity --scope opencode-free --confirm --over-api <absolute-http(s)-URL>`
      读取该作用域全部分组成员，一次批量写入每个账号的原生 `concurrency=1`，再逐账号回读。
    - 已全部对齐时只读核验并返回 `mutation=false`，不重复提交 bulk-update。
    - 该容量是账号级并发，不是分组级全局并发；增删成员后重跑同一命令即可收敛。
  - 探活候选计划必须使用一次集合聚合查询，再按账号回补私有探活分组的用量和错误；
    禁止恢复逐账号 `LATERAL` 或相关子查询。该查询属于自动读队列，必须在读代理语句
    超时前完成，不能让一个大作用域长期产生 `planned=0` 的失败轮次。
  - 探活并发保护按作用域维护。相同作用域的重叠轮次可以标记 `in-flight` 并跳过，
    Codex、Claude、Grok 之间必须互不阻塞；不能用一个全局运行标志把其他作用域误判为 skip。
  - 自动探活的单账号请求预算使用 `sub2api.idleProbe.accountTimeoutMs`，当前为 120 秒；
    自动轮次总预算使用 `sub2api.idleProbe.roundTimeoutSeconds`，当前为 300 秒。两个字段必须
    同时配置，不能用 300 秒轮次预算替代单请求上限，也不能让轮次预算把单账号请求提前截断为
    30 秒。
  - 自动探活周期使用 `operations.upstreamSchedulingV2.scopes.<scope>.idleProbeIntervalSeconds`；
    未声明时回退到 `sub2api.idleProbe.intervalSeconds`。因此调整单一平台周期时，必须保留
    其他作用域的显式值，避免改变全局默认。
    `config idle-probes --file <scope-policy.json> [--confirm]` 可只修改目标作用域的
    `intervalSeconds`；写入后重启 worker，并从历史核对后续自动轮次的间隔。
  - `priorityAutomation` 是独立的周期优先级写入功能；它不等价于
    `planWrite`。周期写入仍须同时满足 `operations.writePolicy.enabled`，并按平台
    使用相应的写入开关。
  - `upstream-scheduling-v2 scopes|plan --over-api <absolute-http(s)-URL>` 和
    `upstream-scheduling-v2 snapshot --scope <scope> --over-api <absolute-http(s)-URL>` 是只读核对入口；
    `planWrite=false` 时 plan 必须返回 `mutation=false`，不创建写入计划。
  - 首次启用或换题，见[自动空闲探活选题](#自动空闲探活选题)。
  - 探活候选必须按作用域平台和分组查询，模型白名单动态选择
    `operations.upstreamSchedulingV2.scopes.<scope>.idleProbeModels`；未声明时才使用
    `sub2api.idleProbe.platformModels`。作用域候选按新到旧排列，后续元素就是允许的
    有界降级候选；只列一个模型时不存在下一候选，不能假定代码知道业务降级顺序。
    纳入 Codex 的 GPT 账号共用 `codex.idleProbeModels`，自动探活首选 `gpt-6.3-astra`。
    核对范围时按账号检查业务组与 `eligibleGroupIds` 的交集。修改该名单也会改变
    同作用域的模型同步与池质量统计范围。只调选模顺序时保留名单。
    用 `accounts idle-probe plan --scope codex` 核对每个账号的 `probeModels`，
    再查同作用域自动轮次的实际请求。省略作用域会读到平台默认值。
    Grok 使用自己的模型目录。
    白名单必须按新到旧排列；OpenCode Go 按 `deepseek-v4.1-flash`、`glm-5.3`、`glm-5.2`、
    `kimi-k3`、`hy3`；CommandCode 按 `deepseek/deepseek-v4.1-flash`、`gpt-6.1-sol`、
    `gpt-6-sol`、`deepseek/deepseek-v4-pro`。Gemini 当前按 `gemini-4-argon`、`gemini-4-hydrogen`、
    `gemini-3.8-flash`、`gemini-3.1-pro-preview` 的优先顺序探活，不能把 `gemini-2.5-*`
    放在前面。账号存在 `model_mapping` 时，按白名单顺序选择第一个映射命中，不能按 jsonb
    键的原始顺序取第一个。未配置映射时沿用默认模型；显式空映射按无匹配处理。
    映射非空时只探交集。无交集的账号在周期轮次限额前排除，不计入覆盖缺口。
    指定账号的轮次用 `modelSkippedAccountIds` 列出跳过项，初始化单列 `probeSkippedCount`。
    手动指定模型不在已配置映射中也跳过。跳过不发请求，不计为成功、失败或绑定异常。
    不临时改映射。
    同一账号按白名单顺序保存有限个已映射候选；只有首选模型返回 `400`/`404` 或
    HTTP 200 空答案时，才尝试下一个候选。`429`、认证失败、超时、路由失败和 `5xx`
    不消耗后续候选；结果必须保留 `modelAttempts`，不能用最后一次尝试覆盖前面的错误。
    轮次 `errorSummary` 必须由失败账号的 `modelAttempts` 生成可操作诊断，
    至少包含 HTTP 状态、`classification`、`answerClassification`、`errorMarker`、
    最终模型和尝试次数；只有确实没有任何请求证据时才允许说明证据缺失，
    不得用“failed without a specific error”一类泛化文案替代账号级诊断。
    探活失败、
    未就绪和普通记录缺失分别保留，不把工作流 `running` 当作业务成功。探针私有分组的
    平台、基础业务分组和候选账号必须来自同一作用域，Grok 不得绑定 Codex 分组。
  - 作用域探活的 plan/history 是实时读入口，必须绕过通用 API 响应缓存；缓存未刷新不能
    用“缓存尚未刷新”替代当前计划。探活记录必须持久化 `platform` 和 `ready` 状态；
    修复无平台的旧记录前，先回读原生账号平台，平台不匹配时拒绝归属。
  - 作用域可显式声明 `idleProbeCacheMode: full|compact`，覆盖该作用域的账号/平台缓存启发式；
    未声明时才由账号与平台缓存证据选择。声明为 `full` 的作用域不得在任何轮次退回 `compact`，
    计划、轮次记录和 `requestEvidence` 都必须显示实际 `cacheMode`。
  - 作用域可显式声明 `idleProbeCandidateLimit: 1..1000`，覆盖全局候选上限。
    - 需要每轮完整覆盖的独立账号实验必须令该值不小于作用域内可调度账号数。
    - 回执中的 `candidateLimit` 与实际查询参数必须相同，不能用全局默认值冒充作用域配置。
    - `opencode-free` 使用共享出口，自动探活固定
      `idleProbeCandidateLimit: 1` 且 `idleProbeIntervalSeconds >= 3600`。
      TypeScript 配置校验和 Go worker 都必须拒绝更小值，防止整池在 180 秒周期内同时撞锁。
      手动全量探活仍通过 `accounts idle-probe run --accounts <完整ID集合>` 显式执行，
      不删除或截断显式账号集合。
  - `in-flight` 跳过是轮次并发保护，不是探活业务失败；回执必须带同一作用域的
    `runningSince`、`runningForMs` 和续查提示，让调用方知道在等待哪一轮，而不是只看到 skip。
    轮次只有在计划中的未就绪账号不被
    计为成功，且每个已尝试账号具备普通请求记录、`ordinaryLogRecorded` 和最终轮次记录时，
    才能标记成功；HTTP 受理或工作流 `running` 不能单独完成验收。
  - 探活请求必须携带固定缓存前缀，避免短探活在 OpenAI 系上游持续记为
    `cache_read=0` 并触发供应商的零缓存保护。
  - 成本优化按平台和账号两级缓存证据选择前缀，判定只以
    `src/idle-account-probe.ts` 的 `selectProbeCacheMode` 为准。
    - 平台近 24 小时没有任何已知缓存命中时，账号标记为 `compact`。
    - 平台有缓存命中时，只有已知缓存读取样本至少 20 条且零命中的账号标记为 `compact`；
      其余账号标记为 `full`。两种标签不改变发送的 history。
    - 不得把未知缓存证据当作零命中；平台级无命中与账号级已确认零命中必须分别可见。
- 每轮有候选时回读 monitor-user 的身份和余额。并发请求会预占费用，
  余额降至 owning YAML 的 `idleProbe.isolation.userBalance` 一半或以下时，
  通过原生余额接口补足差额并回读。身份或余额无效时不入账，记录检查错误。
  加款响应失败时回读同一账号，不在同一次检查中重放加款。
  回读确认已超过补充线时标记 `recoveredByReadback`。
  回读确认仍无余额时记录未发送题数 `blocked`，当批不发，下一轮重新核对。
  不把未发送的题记为上游失败。正余额或读取失败不阻止已有有效绑定的探活。
  不得仅依赖 `.state/idle-probe/probe-keys.json` 的 `funded` 历史标记，也不得把余额修复当作
  业务成功；请求、普通用量、答案和轮次终态仍须全部成立。
    - 所有作用域、数学探活和工具探活共享同一段确定性 history：48 组固定算术示例，
      比 64 组版本少四分之一。固定前缀长度须留出缓存门槛余量；8 组不再使用。
      工具定义和最终判定不变。`full` / `compact` 仅保留原有证据标签，不再选不同正文。
    - 固定题干、工具载荷格式和回执规则纳入缓存前缀和指纹；最终用户消息只带本轮数值、
      题号或 challenge。工具回执回合保留首回合前缀，只追加真实工具调用和回执。
    - 缩短 history 后须从多个成功请求核对实际上游缓存读取；不要求逐次命中，
      不以字符数或估算 token 代替命中回执。还要核对请求成功率及同账号、同模型单位成本。
    - 前缀必须是纯常量：时间戳、随机 nonce、账号 ID、分组、租户、请求 ID 和运行状态
      不得进入前缀；易变内容只能放在前缀之后的最终问题里。
    - 同一探活器在不同轮次、不同进程和重启后必须生成完全相同的
      `cachePrefixFingerprint`；改变前缀内容必须视为缓存契约变更并同步更新测试。
    - 探活结果必须区分 `requestKind=probe`，并记录 `cachePrefixFingerprint`、
      `cacheReadTokens`、`cacheReadField` 和 `cacheHit`。上游未返回缓存字段时三者保持
      `null`，不得把缺失当作 `0`；只有明确返回 `cached_tokens > 0` 才能记为命中。
    - 缓存读取字段优先读取 `input_tokens_details.cached_tokens`，其次读取
      `prompt_tokens_details.cached_tokens`、`cache_read_input_tokens`、
      `cache_read_tokens` 和 `cached_tokens`；原始字段名保留在 `cacheReadField` 便于审计。
    - 探活历史必须持久化 `cacheReadTokens`、`cacheReadField`、`cacheHit`、`inputTokens`、
      `outputTokens`、`cacheMode`、`cachePrefixFingerprint` 和账号名称；不得只留在一次性响应中。
      `cacheMode` 区分完整前缀与紧凑前缀，页面必须显示紧凑前缀条数，便于核对省钱动作的范围。
    - 页面命中率只按 `cacheHit` 已知的请求计算，`null` 单独计为未知且不进入分母。
      自动探活和手动探活分别聚合，不合并成一个比例；摘要与每轮行同时显示分母。
    - 重新计费输入 token 在缓存读取量是输入总量子集时取
      `max(0, inputTokens - cacheReadTokens)`；`cache_read_input_tokens` 或
      `cache_read_tokens` 等独立计数字段直接使用 `inputTokens`。任一输入缺失时显示未知，
      不得写 0。
    - 旧轮次缺少可靠缓存字段时显示未知；不得根据缺失值反推未命中。没有逐账号证据的
      已尝试轮次按实际尝试数计为未知，未尝试的空轮次显示“无请求”，两者都不写 0。
      页面现有 V2 读模型缓存继续使用独立名称，不与“探活缓存命中”混用。
  - 探活专用 Key 的用量和错误记录以 `api_key_id` 归属账号；Sub2API 对路由失败可能不写
    `account_id`，评分和候选查询必须通过 `api2business-probe-<accountId>` 或平台命名的
    私有分组回补账号归属。失败记录不能因 `account_id` 为空而从样本、失败率或 TTFT 证据中
    消失；普通用户流量仍不能反向归入探活账号。
  - 覆盖判定只认同作用域 `accounts idle-probe coverage` 的专用 Key 记录；
    plan 的 `availableSampleCount` 是评分可用样本，不等于探活专用 Key 已覆盖。
    - coverage 同时返回账号的 `businessSampleCount`/`businessLatestAt`/`trafficSampled`。
      有真实业务样本但本轮未被 idle 计划选中的账号会进入
      `trafficSampledMissingCount`，只有 `actionableMissingAccountIds` 才是需要修复的
      探活绑定缺口；严格口径 `ok=false` 与可执行缺口分开阅读，不能把忙碌账号当作无样本。
  - active 且 `schedulable=true` 但缺少私有探活绑定的账号，会被每轮计划记为
    `unready`；自动轮次必须在 `provisionCandidateLimit` 预算内调用隔离绑定的
    `ensure()` 修复后重试，不能只等待下一轮。
    - 修复成功才进入本轮的 ready/attempted 集合。
    - 修复失败写入 `repairFailures`、保留 `unreadyAccountIds`，并由
      `errorSummary` 披露有界错误；`ok` 必须同时要求无修复失败。
  - 持续 `planned > ready` 或同一账号连续 unready 时，先按平台、业务分组和
    私有探活绑定归因，再检查 coverage；不要只增加轮次、放宽超时或把 unready 当无样本。
  - V2 页面复用既有质量、趋势、参与比例、账号、错误、调整、探活和调度组件；
    后台对账结果只作为 CLI/API 证据，不投影成页面事实。
  - V2 账号、错误、调整和探活表格统一复用共享排序组件；点击表头或使用键盘
    Enter/空格切换升降序，缺失值固定排在末尾，筛选和分页在当前作用域内保持排序结果。
  - 作用域深链统一使用 `/upstream-scheduling-v2?scope=<scope-name>`；例如
    `?scope=codex`、`?scope=claude`、`?scope=grok`、`?scope=deepseek`。首次打开、切换、浏览器前进后退和
    刷新都以 URL 中的作用域为准，未知或已停用作用域回退到 owning YAML 的默认作用域。
  - 作用域与 OAuth 号池可以用左右方向键、Home、End 移动焦点，Enter 或空格确认选择。
    评分正在刷新或已过期时，只沿用有完整标记、有效时间、非空账号和有效综合分的上次快照。
    标明上次时间、刷新中或过期，未拿到快照则提示不可用。
    页面就绪只说明数据可查看。调度决策仍以服务端证据为准。
  - V2 页面只读快照默认每 30 秒自动刷新一次，间隔可在页面选择 30 秒、60 秒、2 分钟、
    5 分钟或关闭；选择保存在浏览器本地。自动刷新使用快照接口的显式 refresh 请求，
    只更新读模型缓存，不触发探活、优先级调整、模型同步或任何上游写入。刷新失败时保留
    上一次成功快照，并在数据状态中显示失败原因，下一轮仍按失败完成时间重新计时。
  - Codex、Claude、Grok、DeepSeek 和 Gemini 是平等作用域。每个作用域的平台、分组、成本、评分、优先级、
    自动调度和探活是否启用均以该作用域开关为准，不把其他作用域数据互相投影。
  - 页面历史按 `profiles` 过滤。
  - 投影标签与 Go worker 的探活、模型同步允许列表必须覆盖同一组已启用作用域。
  - YAML 开关为真而允许列表排除该平台时，定时工作流不会保持。
  - Grok 作用域使用 `platform: grok` 和 `sub2api.grokPriorityPlan.eligibleGroupIds`，
    只允许实时分组「【稳定·企业级】Grok」；「【不稳定·限时3折】grok-4.5(全都映射到
    grok-4.5)」不得进入 Grok 作用域、池质量或优先级计划。分组 ID 只从 owning YAML
    维护，不能在页面或 CLI 里另建映射。
    `grokPriorityPlan.forceNormalizedTopK: true` 让 Grok 优先级计划每次按 YAML 的
    `minimumPriority` 起始，使用规范化 top-k 值重排，避免旧优先级锚点把首位抬高；top-k
    内的值保持严格递增，超出 top-k 的账号仍落在 `maximumPriority` 尾部。
    可以独立打开 `features.priorityAutomation` 和 `features.idleProbe`；关闭探活的作用域
    快照和池质量读取不创建探活记录。手动核验任一作用域时使用
    `accounts idle-probe plan|reconcile|run --scope <configured-scope> --over-api <absolute-http(s)-URL>`；确认
    普通请求记录、`ordinaryLogRecorded` 和轮次记录成功后，才打开对应作用域的探活开关。
  - Grok 评分和优先级的质量权重由 owning YAML 的 `grokScorePolicy` 与
    `grokPriorityPlan` 独立控制。当前生产配置将优先级质量权重设为可靠性 70、延迟 30、
    成本 0；质量更高的账号必须排在仅成本更低的账号之前，计划仍按
    `minimumPriority` 起始的规范化 top-k 写入。
  - Gemini 使用独立的 `geminiScorePolicy`、`geminiPriorityPlan` 和 `platform: gemini` 作用域；
    试运行分组只认 owning YAML 的 `eligibleGroupIds`，不并入 antigravity 的独占 Gemini 分组。
    Gemini API-key 的数值探活走普通网关 Chat Completions；不能套用 Codex Responses 路径。
  - V2 的间隔和样本档位从 `scopes`、`snapshot` 回读；旧 priority automation 和
    priority plan 命令不再存在。
  - V2 首屏读取先返回按作用域持久化的读模型缓存；缓存未过
    `operations.upstreamSchedulingV2.readModelCacheSeconds` 时直接命中，过期时先返回陈旧
    快照并后台刷新。冷启动或显式刷新才等待重建；重建失败保留上一份快照，不把账号、额度
    或评分清空为零。页面通过 `cache.state` 显示命中、陈旧后台刷新或刚完成刷新。
  - 读模型完整性以 `cache.complete` 与 `cache.sections` 为准。
    - `capturedAt` 仅表示快照组装时间，不证明每个分项重新读取成功。
    - 分项返回 `state=fresh|stale|unavailable`、`observedAt` 和 `error`。
    - 失败时保留该分项原数据与原成功时间，不把空数组、零值或新组装时间当成恢复。
    - `failedSections` 列出当前失败分项；`lastCompleteAt` 只在全部分项成功时更新。
  - 新鲜度检查显式使用 `--refresh`；失败后最多追加一次 `--cache-only`。
    - 缓存读取不重试刷新、不延长本轮间隔。
    - 部分失败的分项按原成功时间计算年龄，不能仅凭新的 `capturedAt` 解除告警。
    - 30 秒缓存 TTL 与 owning YAML 的告警时间阈值分别判定。
  - 经营数据库读取按 `sub2api.scoreDatabase.statementTimeoutMs` 取得有界预算。
    - 原生 SQL 查询超时时调用 `cancel()`，回收对应的读池并最多重试一次只读查询。
    - 第二次失败返回原错误并退役失败池，不留下无期限挂起查询。
    - 健康查询使用更短预算；主池恢复不重建持有优先级 advisory lock 的独立池。
    - 主池保留两个连接，避免间歇探测后只剩单连接排队。锁池保留专用连接。其余池空闲回收沿用读取预算，向上取整到秒。连接用途见[经营库连接隔离](#经营库连接隔离)。
      退役旧池必须向驱动传入正数关闭期限，外层等待超时只表示未确认关闭。
      复验时按 `api2business-operations-main` 与 `api2business-operations-priority`
      区分连接，确认旧进程号已从 `pg_stat_activity` 消失，锁连接未更换。
    - 快照持久化超时取消并返回失败，不自动重放业务写入。
    - `reads status` 同时披露 broker 和 `operationsDatabase` 的恢复次数与读取超时。
      经营库的 `retirementFailures` 统计退役失败或未确认次数。

  - 评分刷新失败时必须保留最后一次成功的账号数据，并让刷新作业以失败终态返回；
    不得把带旧 `refreshedAt` 的陈旧快照报告为本次刷新成功。排查停更时同时核对
    `scores rank --over-api <absolute-http(s)-URL>` 的真实 `refreshedAt`、worker 活动错误和数据库查询错误，
    不能只看页面仍能显示旧缓存。
  - 评分 SQL 读取上游地址时使用 `accounts.credentials->>'base_url'`；`accounts` 表没有
    `base_url` 列。修改账号链接投影前必须以原生表结构和现有上游查询为准，并通过真实
    `scores rank --over-api <absolute-http(s)-URL>` 回读验证，避免共用评分刷新因列错误连续失败。
  - V2 读模型的重型错误明细查询必须进入自动读队列；它失败或超时时保留旧读模型，
    不得占满单连接读队列，阻塞评分、额度和下一轮调度。单轮活动失败后由 Temporal
    工作流在该轮结束时间之后等待配置间隔，再开始下一轮，不得立即密集重试。
  - 额度采样轮次中的 OAuth、上游用量和池质量查询必须串行提交；读代理只有一个数据库
    连接时不得在同一轮并发提交三个重查询。每个子查询失败仍继续同轮其余子查询，轮次
    结束后按配置间隔等待，避免一个查询失败或排队超时把额度监控拖成 HTTP 502。
  - 修改页面投影后必须更新静态资源并重新读取正式入口；CLI/API 事实先于截图，截图
    只用于人工核对真实页面。
  - `scores rank` 的单账号评分包含该账号绑定的专用探活样本，用于补足用户请求不足；
    探活产生的 502、503、524、延迟和切号结果按正常评分规则计入。
  - `scores pool-quality` 排除内部 monitor 和 `api2business-probe-*` 探活，只衡量真实
    用户业务池；比较账号分、池分和优先级分时必须同时报告样本范围。
  - 池级评分的新鲜度只看自身 `sampledAt`，不能用页面或 V2 快照时间替代。
    - 页面展示评分采样时间；超过配置采样周期与三个串行活动预算时标记陈旧。
    - 顶部综合分使用本次窗口分；历史滚动分单独展示，不互相替代。
    - 池级查询超时会保留旧样本，页面仍有数字不代表新策略已经生效。
  - 池级大表查询先筛选窄字段，再按请求去重并选取最近窗口，最后读取正文分类。
    - 语音、探活和非目标模型在窗口截取前排除；同请求成功优先的规则保持不变。
    - 不以提前截断候选、延长超时或修改评分公式掩盖查询性能问题。
    - 池级采样与错误明细共用外层时间下界。
      - 下界写在 `raw_requests`，不写进 `eligible_usage`，窗口前的成功仍能覆盖后到的错误。
      - 采样先取 24 小时。
      - 最近 1000 条未满再取 7 天。
      - 两窗都不足才查全历史。
      - 有界查询超时后不再放宽窗口。
    - 每个已启用作用域在同一轮内分别采样，成功后立即持久化；新增 Gemini 时同样要求独立样本。
      - 一个作用域失败只记录该作用域，其余作用域继续。
      - 全部失败才让本轮活动失败。
  - 账号分、池分和优先级排序分不可互相替代，报告中必须写明查询命令、时间窗口、
    探活是否纳入及滚动或即时口径。
- 账号额度来源：
  - V2 账号余额只读取额度监控已经持久化的 `api2business_upstream_usage_cache`，与额度
    监控页面使用同一缓存口径，不为补齐 V2 快照再次请求供应商额度接口。
  - 同钱包别名、最新成功有限余额投影、失败保留和旧接口一致性统一见
    [额度监控](quota-monitoring.md)；本节只规定 V2 不得绕过该缓存。
  - 快照返回 `quotaCoverage`，包含账号总数、缓存行覆盖数、数值余额数、已知不限额数、
    不可用账号 ID、缺失账号 ID、`cacheRowsComplete` 和数值 `complete`；
    `complete=false` 时页面必须显示缺失或不可用范围，不能把未知额度当作零或最低优先级。
    账号行的 `quotaCacheStatus` 明确区分 `cached`、`unlimited`、`unavailable` 和 `missing`，
    不允许用短横线掩盖缓存状态。
  - 钱包汇总仍读取额度监控的持久化汇总；共享余额可以投影到账号行用于展示，但账号级
    用量、成本、状态和质量证据不能被钱包级余额替代。
  - New API 额度采样只使用 API Key 请求；同一 `walletKey` 的多个域名和别名共享钱包余额
    证据，不创建登录 Session，也不会触发上游会话限流。
  - Key 级“不限额”或缺少账号钱包证据不是余额成功样本；不能覆盖历史成功的数值余额。
    采样失败、限流和不可换算都保留当前结果用于诊断，作用域仍从最近成功的共享钱包缓存
    投影余额，直到新的权威数值样本到达。
- Claude `Upstream access forbidden` 的切号边界：
  - `config/failover-templates/claude.yaml` 已按 Anthropic 平台配置精确的 `502` 状态码与
    `upstream access forbidden` 关键词，且运行时已回读到全部 Claude API-key 账号。
  - 如果供应商返回 HTTP 200 和有效 JSON `type=error` 正文，当前非流式处理只校验 JSON，
    随后按 200 透传，不进入 HTTP 错误切号模板；不能用日志中的语义 502 推断真实 HTTP
    状态码，也不能仅凭状态差异断定是 SSE。
  - 此类 200 错误信封要实现切号，必须先在 Sub2API 网关识别错误正文并进入原生 failover
    路径，再由运行面验证。扩大 403 或增加 200 模板均不能修复绕过模板的处理路径。
  - 模板调查先同时核对 `stream`、记录状态、语义上游状态、响应正文和模板回读；模板
    本身已有精确规则且错误不进入匹配路径时，不再堆叠近义词规则。
- 充值候选分析：
  - `upstreams recharge-candidates --over-api <absolute-http(s)-URL>` 同时列出当前欠费账号和最新人民币余额低于
    `operations.upstreamManagement.rechargeCandidates.lowBalanceCny` 的账号，默认阈值为 `¥10`；等于阈值不纳入低余额候选。
  - 当前错误匹配额度不足时标记为 `billing-depleted`；已知余额为零时标记为
    `balance-depleted`；已知余额大于零但低于阈值时标记为 `low-balance`。
  - 欠费账号以当前账号错误仍匹配 YAML 额度不足关键词时的最近错误为锚点；低余额账号以共享 wallet 最新成功额度采样为锚点。
  - 两类候选均只分析锚点前 `lookbackHours` 小时，默认 24 小时；锚点之后的失败不进入充值价值评分。
- 查询通过 Api2Business host PostgreSQL 最新 wallet 快照和一次 Sub2API 排队单连接查询完成；
  Sub2API 查询 authority 是 NC01 本地专用数据库，不按账号循环打数据库。
  - 历史表现排除 monitor-user 探针、Luna、语音、模型不存在、余额不足、failover 中间事件和非业务端点，使用与账号评分相同的可计分错误口径。
  - 输出推荐分及其余额、质量、请求量、失败率、TTFT P95、API 产出和上游成本分项，推荐分只用于采购排序，不改变调度权重。
  - `retiredSuppliers` 按标准化供应商域名声明退场名单；同域名下全部现有和未来账号保留审计结果，但固定标记为 `supplier-retired`，不得进入充值推荐。
  - 排队读取超时是查询失败，不是空的欠费或低余额名单。
- 自动调整每轮有界超时，失败后跳过本轮并从结束时间计算下一轮。
- 任何真实写操作先展示计划，再显式确认并回读验证。
- 优先级写后终态以同一 Sub2API 目标的原生账号 GET 回读为准；写入 HTTP 成功或另一数据库
  broker 的投影不能替代目标账号实际值。
  - 每个批次只有在全部目标账号的 `id`、`priority` 和账号类型回读一致时才可标记成功。
  - 写入接口返回成功但原生优先级未变化时，批次必须失败并保留期望值与实际不匹配项。
- 单个请求的切号判定优先使用 `errors inspect --request-id <request-id> --over-api <absolute-http(s)-URL>`；该入口并行取得诊断链和请求详情。需要只看聚合诊断时才使用 `errors diagnose --request-id <request-id> --over-api <absolute-http(s)-URL>`，不要用大范围错误列表推断单请求是否命中模板。
- 按模型排障使用 `errors diagnose --model <exact-model-id> --limit <N> --top <N> --over-api <absolute-http(s)-URL>`。返回的模型 × 账号 × 链矩阵与样本链均来自已持久化尝试；运行面未记录的候选排除原因必须标记为未知，不能反推。
- `--top` 只返回排序后的有限样本链（默认 50，上限 100），不等于全窗链数；全窗核对必须按 `--model` 或 `--request-id` 拆分，或先读 `errors list` 再逐条 `errors inspect`，不能把 topN 当全窗。
- 精确诊断中的 `responseEvidence` 只展示限长脱敏摘要；`available=false` 表示运行面没有持久化可读正文，不能把包装层错误文本当作供应商业务原因。

## 调度发布复验

从最终发布或批次恢复回执取带时区的开始时间，等预期轮次结束。
核对 Codex 账号时在仓库根执行一次。只查调度执行时将 `review --summary` 换成 `verify`。

```bash
bun skills/api2business/scripts/api2business-cli.ts upstream-scheduling-v2 review --summary \
  --since "$released_at" --over-api https://api2business.hwpod.com --json
```

- 默认核对全部启用自动调度的作用域。只看 Codex 加 `--scope codex`。
  `--rounds` 默认为 2，可选 1 到 25。每域从快照历史选取起点之后的独立自动优先级轮次。
  `pending` 会返回 `round-in-progress`，等该轮结束后保留原起点重查。
  `review` 另取一次计划和一次原生批量回读。无需手写 SQL、逐账号查询或重复运行 `verify`。
- 追加 `--accounts` 和恢复回执里的 ID 列表可查看 `promotion.batch`。
  全池仍参与检查。去掉 `--summary` 后从 `promotion.accounts` 查原生状态、优先级和通过数。
- 每域写回查 `results[].rounds`。全池差异和违规查顶层 `promotion.mismatches`、
  `promotion.violations`。字段缺失不能解读成空列表。
- 发布后没有足量轮次、快照陈旧、轮次失败、实际写回数不符或缺失证据均返回非零。
  变更和回读同时为零是有效结果。失败域看 `sectionErrors` 和 `sectionFailures` 的耗时与采样时间。
  超时再查 `reads status` 的 `operationsDatabase`，区分读池排队、连接回收和数据库等待。
  按版本分开看累计计数。单次锁等待不能定位持锁方，优化后未复现也不能证明根因消失。

### 热门探活自查

启用[热门检测](#热门账号加密检测与恢复)后，上述命令同时返回 `hotProbes`。
仅关注指定账号时加 `--scope codex --accounts <ID列表>`，席位和指纹统计仍覆盖整轮。

- [ ] 看 `historyAvailable`、`historyError` 和 `observed`。
  快照中起点之后的自动探活按操作 ID 去重，最多展示 `--rounds` 轮。
  调度通过不能证明已观察到探活。缺轮次先看起点和快照范围。
- [ ] 看每轮 `counts`、`missingEvidence` 和 `errorSummary`。
  区分热门、恢复、轮转和未知席位。评分读取失败会影响选人，仍可继续探活。
  只在选人异常时用 `accounts idle-probe plan` 看下一轮候选。
  查更早的实测用 `accounts idle-probe history --page N`。
  两者均加 `--scope codex --over-api https://api2business.hwpod.com --json`。
- [ ] 核对 `accounts` 的业务请求数、糖果结果和指纹置信度。
  看 `fingerprint.reasons`、`withoutFingerprint` 和 `invalidAccountIds`。
  指纹只用带缓存的流式请求，实际命中、未命中和未知分开看 `cache`。
  按[双评分规则](#自动指纹与糖果题双评分)区分低分、超时和缺样本。
- [ ] `priority` 仅按探活操作 ID 关联快速调度计划。
  为 `null` 时未找到对应计划，可能没有状态变化或历史不在窗口内。
  不按相邻时间猜测，也不据此断言写回成功或失败。
  有计划时查看 `status`、`error`、`changed` 和 `verified`。
  `afterRoundMs` 从探活结束算到计划结束，含排队和计算时间。
- [ ] 对照当轮 `transition` 的原值、目标值、是否选中及恢复进度。
  `scoreUpdated` 只比较快照时间和计划结束时间，无法证明由哪次刷新产生。
  `current` 列出当前计划和原生优先级。历史写入以当轮回读为准。
  `promotion.held` 与糖果未达标的 `pending` 可重叠，任一偏离尾档均计入 `violations`。
  自动降权和恢复保留分组，不手动移组、不补发付费探针。

### 账号恢复与提档自查

- [ ] 用户要求的是低优先级自然探活，还是完全隔离？尾档仍能兜底。
  需要零流量时单独确认隔离方案。核验期间不要重放恢复、手动发题或触发重排。
- [ ] 核对 `violations` 和 `missing`。未达标账号的目标或原生优先级偏离尾档、批次账号缺失均失败。
  固定优先级单列。已达标仅获得排名资格，检查 `schedulable` 和 `status` 区分停调及上游错误。
- [ ] 核对 `mismatches`。计划可能先于下一轮写回，普通排名差异单列。
  仅对异常账号用 `priority history --scope codex --account <ID>` 对齐生效轮次。
- [ ] 检查 `groupsSeen`。计划账号可能同时服务候选组以外的业务组。
  从起点到计划生成时间按左闭右开统计，排除私有探活和配置的中转密钥。
  自用名单与[用户用量](../../../docs/specs/user-usage.md)共用。
  `usage` 为计划账号总量，`pendingUsage` 为当前未达标名单的历史用量。
  外部、自用、身份未知和错误日志行数分别看，候选组内未归入计划的记录见 `outsidePlan`。
- [ ] `pendingHits` 有命中时核对请求发生时的通过数。当前名单只能用于回溯筛选。
  错误行可能是切号中间记录，用户影响另查请求链。零命中仅适用于观察窗口。
- [ ] 分开报告调度执行、`probeHealth`、实际用户影响。比较同账号多轮反转再判断防抖。
  桌面、手机核图要直接看到逐行进度或停调状态，新增入口要显示初始优先级和兜底提示。

- 成本复盘先查 `observability probe-costs`，再按需对账。
  逐请求关联要先用已知成功记录作阳性对照。对照也未命中时先检查关联键和时间窗，
  不据此声称失败请求全部免费。计费边界见[探活成本](../../../docs/specs/operational-observability.md#探活成本)。

## 探活可达性与排序稳定性

- 完整额度窗口先看有效剩余百分比，缺失时看绝对剩余量。两者未知不判耗尽。
- 评分保留期内，按账号最近两次不同探活判断连续失败，最新通过即解除。
  所有自动探活的 HTTP 拒绝按请求和专属组核对网关事实。
  平台计费拒绝、路由失败、无法归因的异常均跳过，继续找更早的有效样本。
  已选账号返回的上游 403 仍计失败。连接异常须有连接错误证据，取消不算。
  单工具探活缺普通日志但收到可归因的 HTTP 4xx/5xx 时，只提供可达性证据，
  不据此追加供应商扣分。连续失败的零样本账号不参与暖启动或探索，固定档不变。
- 快照 data.probeHealth 仅在证据新鲜且全部可用候选连续失败时报告 all-failed。
  无候选、样本不足和快照陈旧分别报告，不自动停池。
- 综合分四舍五入到相同十分位时优先保留有效在位顺序，再按账号 ID 排序。
  跨档仍按综合分排序。有降档账号且标准档位能避开尾档时，稳定排序不得沿用尾档。

### 零样本账号暖启动优先级

- 本规则统一适用于 Codex、Claude、Grok、DeepSeek、OpenCode 和 Gemini 优先级作用域。
- 零样本账号指同一 `platform` 与 `eligibleGroupIds` 内、`score=null` 且
  `observedAttempts=0` 的账号。
- 仅当作用域 `explorationWeight=0` 时启用暖启动，仍须符合[糖果题提档](#糖果题提档)。
  - 账号必须 `currentAvailable=true`，并排除 `fixedPriorities`。
  - 暖启动优先级取本轮同作用域、当前可用、非固定、且当前 priority 严格落在
    `[minimumPriority, maximumPriority)` 内的账号优先级算术平均，再四舍五入。
  - 低于 `minimumPriority` 的越界运行值不是有效参考，不得混入平均；这包括新账号历史默认值。
  - 平均值必须排除 `maximumPriority`；不得把已经处于最低档的账号计入分母。
  - 排除最低档后没有可平均账号时，固定使用 `150`。
  - 暖启动不得因四舍五入落到 `maximumPriority`；结果限制在配置优先级范围内且低于该值。
- 计划行使用 `priorityMode=zero-sample-average` 或
  `priorityMode=zero-sample-fallback`，便于回读本轮依据。
- `fixedPriorities` 账号不参与平均值，也不被暖启动改写；不可用零样本账号和已评分但未进入
  top-k 的账号仍保持 `priorityMode=topk-tail`。
- 作用域启用 `explorationWeight>0` 时保留既有探索排名，不重复套用暖启动。
- `150` 是零样本空池回退保护值，不是新账号默认优先级，也不得写入 `fixedPriorities`。

## 稳定性观察与用户报错

- 先固定查询来源：
  - 运行面取 owning YAML 的 `monitor.target`，CLI/API 目标取 `runtime` 配置。
  - 同时记录业务入口、精确模型、请求分组及所用认证方式；认证值不得输出。
  - 读取仍走 API 排队 broker，不因临时调查改为直连数据库。
- 截图提示只用于定位，不作为上游原因：
  - “当前模型暂时不可用”不等于模型不存在。
  - 客户端把 HTTP 400 显示成参数或格式错误时，先用 `responseEvidence`
    核对是否来自上游正文，不能直接断定是网关包装或客户参数错误。
  - 模板关键词只取上游响应体里的精确短语。
  - 先取得请求 ID；缺少时用用户邮箱、时区明确的时间段和精确模型定位。
  - 截图转写的请求 ID 先用账号、精确模型和时间窗核对。
  - 单次 inspect 找不到 ID，不能直接判定请求不存在。
  - 客户端或上游返回的 Request ID 不是网关请求 ID。
  - 文件名时间只能辅助缩小范围，不能单独把相邻请求认作同一用户故障。
  - 同时保留上下游状态码；下游 `499` 与上游 `524` 可以同时出现。
  - 不仅凭 `499` 断言用户主动取消，也不把它解释为模板状态码配错。
- 观察窗口使用明确的开始、结束时间：
  - 按实际墙钟持续观察，结束时按固定窗口汇总，不用最近 N 条替代完整时段。
  - 错误诊断默认排除探针，但不默认排除管理员；与其他报表对比前核对口径。
  - 质量统计排除 Luna 和本节定义的语音请求；同时区分全业务流量与 API-key 通道样本。
  - 采集最近 N 条错误会偏向失败；展示链还按未恢复、切号、尝试次数和时间排序。
  - 对采样或截断结果，不计算全量请求失败率；分别报告错误数、成功用量数和覆盖范围。
  - 用量可能以 `client:`、`local:` 等 ID 记录，错误使用另一请求 ID。
  - 关联键不一致时保留恢复未知，不按相近时间猜测同一请求；用户后续重试成功也不等于原请求切号恢复。
- 调整优先级时同时核对自动策略：
  - 隔离暂时并入自动计划分组后的优先级保留，见上文创建收口，不在这里另写一套。
  - 手工优先级可能在下一轮自动调度中被覆盖，必须回读下一轮实际结果。
  - 用户授权保留人工降权时，可使用已有 `fixedPriorities`，其他账号继续自动排序。
  - 固定项会退出动态排序；优先级取 owning 策略范围，不把现场账号或数值写成默认规则。
  - 降权只改变选择偏好；既有会话绑定、在途请求和剩余候选都可能使该账号继续承接流量。
  - 再次报错时先核对生效时间、账号状态与请求链，不把提交成功当作业务恢复。
- 模板与恢复的边界：
  - 出现 `gateway.failover_suppressed_after_semantic_output` 时，增加关键词不能让已提交响应重新切号。
  - 已归属的 internal 上游 5xx 按评分规则计入失败，不能仅因 internal 标签漏计。
  - 模板完整且降权仍不能控制持续故障时，只在用户授权范围内暂停具体通道，不扩大为整个供应商。
  - 恢复前评估自动排序会不会将故障通道重新提到前列；仅读取评分模拟不证明业务健康。
  - 获准恢复时先使用合适的低优先级，并回读状态、优先级及后续实际流量。
  - 无新增样本、无新增错误、低优先级恢复和已验证健康必须分别表述。
  - 有界观察结束后停止本轮监控；遗留风险和人工固定项在交付中明确说明，不暗示仍有后台值守。

### OpenCode Free 共享出口 lane 锁

- `opencode-free` 的 17 个单账号上游共用 `direct` 出口。
  - 每个账号的原生并发容量固定为 1；共享出口仍可能被其他请求占用，不能把账号并发 1
    解释为上游 lane 的全局单并发。
  - 上游 `429` 正文出现 `our free model is holding this lane shut locally` 或
    `Free usage limit reached` 时，归因 `lane_locked`，不能归因单账号故障。
  - 错误投影保留 `failureScope=shared-outlet`、`accountScoped=false` 和
    `accountSwitchCanBypass=false`；切号不能绕过同一个出口锁。
  - 正文可解析时保留 ISO `recordedAt` 和 `liftsAt`；缺少时区或时间时返回 `null`，
    不用请求时间猜测锁窗口。
  - 锁未解除前只等待 `liftsAt`、停止自动探活或更换出口，不并发轮询整池账号。
  - `errors diagnose` 的稳定短语和最终签名使用 `lane_locked`，人类输出单独显示共享出口证据。

## 评分、容量与冷却联动评估

### 自动巡检低分归因与处置

- 每轮主动比较所有已启用作用域的候选质量、池级质量与实际承流分布。
  - 综合分低、持续下滑或业务 SLO 未达标时，必须下钻，不能只抄分数或等待用户报错。
  - 先核对采样时间和覆盖，排除语音、探活及已归因的下游账务限制。
  - 陈旧、缺失或查询失败先修 Api2Business 的采集与查询，不判为上游整体质量差。
- 高分候选存在而实际池分低时，优先怀疑调度与流量分配问题。
  - 分差是调查线索，不能直接比较不同公式、模型、分组和窗口得出确定根因。
  - 核对候选在目标业务模型及分组内可用，且有足够业务样本或明确标注的探活证据。
  - 比较高质量候选与实际主力的请求数、成功率、有效 TTFT P95 和流量占比。
  - 检查自动调整终态、阻断原因、查询与排队耗时、原生优先级、容量、额度、冷却及会话绑定。
- 调度异常属于用户授权的主动修复范围，不以日常非宕机通知等待代替修复。
  - 使用现有受控入口修复已确认的配置漂移、执行链路或 Api2Business 缺陷。
  - 重跑受影响作用域的原优先级执行入口，核对实际写入数和原生账号回读。
  - 核对下一定时周期，并用生效后的自然流量验证分配和业务指标；无流量保持待观察。
  - 不通过修改评分公式、排除真实文本失败或反复扩大优先级差距制造恢复。
  - Sub2API 仅操作既有配置和运维入口，不修改其源码或部署新实现。
- 可用且兼容目标模型的候选整体质量不足时，归因为上游供给质量不足并邮件说明。
  - 排除健康候选被误筛、陈旧评分、未生效优先级、容量或冷却限制后再作结论。
  - 披露范围、窗口、请求与 TTFT 样本、成功率、慢或失败账号及主力模型影响。
  - 说明已尝试措施、仍不能改善的外部原因、可用备选和补充优质供给建议。
  - 没有健康候选、健康候选容量不足和证据不足分别报告，不统称整个账号池不可用。
- 邮件用简短要点说明调度、供给、混合原因或证据不足，充值部分保持分级表格。
  - 单个上游质量波动的路由处置与外部协助边界见
    [巡检处置范围](../../../docs/specs/operational-observability.md#巡检处置范围)。
  - 已修复调度报告动作与效果；整体质量不足必须主动通知，不等用户追问。
  - 邮件入队不算交付，沿原任务核验发送与收件终态。
  - 正文结构与紧急处置说明统一见
    [巡检邮件呈现](../../../docs/specs/operational-observability.md#巡检邮件呈现)。
  - 投递入口引用项目技能，不另建重复自动任务。

- 先区分三类分数：
  - 账号质量分来自各账号的样本窗口；
  - 池级质量分汇总实际请求后，按 `poolScorePolicy` 重新计算，不是账号分的平均值；
  - 优先级计划使用独立的线性排序分，不能直接用质量分推断排序结果。
- 解读池分时同时报告：
  - `sampledAt`、即时分、滚动分、加权失败率与 TTFT P95；
  - 从 owning YAML 读取可靠性、延迟和基础分权重及零分边界；
  - 超过边界后该分项不再下降，分数贴近基础分不等于请求全部失败；
  - 历史失败退出窗口、延迟下降或流量迁移都可能抬高分数，不能直接归功于最近一次变更。
- 实际业务改善与评分改善分别验收：
  - 以变更生效时间切分等长窗口，统计成功用量、计分错误及被排除的用户可见错误；
  - 最近 N 条错误用于定位，不用于计算整体失败率；
  - 已有池级查询 `src/pool-quality-monitor.ts` 可经排队读取通道复用；
  - 使用最近 N 条结果覆盖固定时段时，先确认最早记录早于窗口起点；
  - 无新增错误但也无请求，不能证明恢复；原会话未重试时明确保留待验收状态。
- 高分账号承流不足时先看实际限制：
  - 原生管理 API 回读优先级、并发上限、当前并发和模型冷却；
  - 核对 `fixedPriorities` 是否让恢复健康的账号退出动态排序；
  - 同一会话反复命中旧账号时，核对调度源码中的会话绑定顺序及续期机制；
  - 降低优先级不等于迁移已有会话，不能反复扩大优先级差距替代绑定调查；
  - `account_slot_acquire_failed` 是本地并发槽位获取失败，不可仅凭包装后的 502 归因供应商；
  - 本地排队或槽位错误可能进入质量统计，报告中应与上游响应错误分开。
- 恢复动态排序使用现有配置和计划流程：
  - 仅移除用户授权账号的固定项，保留其他人工选择；
  - 重载后确认计划中该账号不再是 `priorityMode=fixed`；
  - 展示动态重新归一化涉及的账号数量，再执行现有计划确认；
  - 用不同样本窗口及原生账号回读核对最终优先级。
- 瞬态冷却与重试分开判断：
  - 自定义规则可能一次命中就冷却，并在对应路径中禁止同账号重试；
  - 已知模型的非认证错误可以只冷却账号与模型组合，不等于整账号或全池不可用；
  - 缩短高频瞬态错误冷却时，只改用户授权规则的时长，其他规则和关键词保持不变；
  - 新时长作用于之后的命中，不能假设已有冷却截止时间自动缩短；
  - 原请求重试能否成功需真实证据，不由“瞬态错误”标签推定。
  - 运行态冷却也可能由隔离探活触发，须核对请求分组再判断是否属于用户业务恢复证据。
  - 诊断正文与同请求转发日志不一致时，先核对每次尝试和响应阶段，不仅凭单个摘要扩模板。
- 网页式 404 的精准切号：
  - 先用请求 ID 确认上游真实状态和正文，客户端包装后的 502 不能替代上游 404；
  - 仅在明确授权后，为已确认的 Nginx 原生 404 HTML 结构添加规则；
  - 原生关键词是任一子串命中，不能把“404”和“Nginx”拆成两个关键词后当作同时满足；
  - 使用同时包含 404 标题及 Nginx 标记的连续片段，并按实际正文处理换行差异；
  - 网页式 404 规则不扩展为通用 404；模型不存在规则独立遵循上文“模型错误”。
  - 验证已捕获页面可命中、普通模型错误与错误状态码不命中，再回读运行态并复测原会话。
- 配置生效：
  - owning YAML 的 `operations.upstreamManagement.templateFiles` 是唯一模板声明；
    `codex` 文件只服务 OpenAI，`claude` 文件只服务 Anthropic，`grok` 文件只服务 Grok。
  - 执行模板写入的是持有该快照的 API 进程。
  - 只转发作业的 Temporal worker 不持有切号规则。
  - API 按主 YAML 及其 `templateFiles` 引用文件的联合指纹热加载：校验通过后替换内存配置，
    并更新运行时切号规则；只修改独立模板文件也会触发加载。
  - 热加载成功的证据是文件修改之后的 `config-hot-reload` 日志。
  - 同时确认运行进程读到的配置文件和模板文件已经含有新关键词。
  - 仓库路径和运行路径可以是同一文件。
  - 以热加载日志里的 `configPath` 为准。
  - 有上述证据时直接提交模板作业，不重启健康的 API。
  - 没有热加载证据时，才用 `native` 生命周期重载持有快照的 API，再提交模板。
  - 模板作业按当时内存规则写入并自行校验。
  - 终态仍要与当前 owning YAML 独立比较账号关键词。
- 业务配置热加载不要求重启 Sub2API 网关。

## 可复用任务复盘

### 评分查询性能与自动调度

- 自动调度查询预算只认 owning YAML 的
  `operations.automationSafety.maximumScoreQueryDurationMs`，示例配置为 `10000` 毫秒。
  - 该字段限制本轮评分查询耗时，不是 HTTP 或 PostgreSQL 的执行超时。
  - 耗时等于预算允许继续；超过预算或耗时未知时，本轮不写入优先级。
  - 不得为了放宽此预算，反而缩短数据库原有的执行超时。
- 多作用域自动调整持续失败时，先比较查询耗时与预算，再核对原工作流终态和实际写入数。
  - `planWrite` 只控制计划写入入口，不能据此判断 `priorityAutomation` 是否执行。
  - 手动触发原优先级工作流后，必须核对原生账号优先级；提交成功不等于调整成功。
- 账号评分将直接归属日志与无账号 ID 的专用探活日志拆为互斥 `UNION ALL` 分支。
  - 直接归属使用账号索引；探活归属同时匹配分组名称、平台和未删除状态。
  - 直接归属的用量按创建时间倒序读取，便于按索引顺序合并两个分支。
    合并后统一过滤语音、Luna、时间范围和探活排除项，再限制窗口、去重和加权。
    不在单个分支提前截断，避免排除项挤掉有效样本。
  - 切号和断开标记按账号与请求一次聚合。多条日志各自命中同一标记时只计一次。
  - 避免相关 `OR EXISTS` 使每个账号重复扫描全局日志时间索引。
- 探活事实先按账号用 `ROW_NUMBER()` 保留最近 `recentCallLimit` 条，再展开
  `request_key`、`request_id` 和 `client_request_id` 三个关联键。
  - 成功 TTFT、失败请求和准备请求分别聚合成账号级 JSONB 映射。
    在展开用量和错误前按账号关联一次，避免每条日志重扫映射。
  - 禁止恢复逐条事实的相关子查询，也禁止把 `request_id`/`client_request_id` 写成关联 `OR`；
    两种写法都会在探活事实增长后把评分查询推过自动调度的 10 秒安全预算。
- V2 自动优先级必须把当前作用域的 `platform` 和 `eligibleGroupIds` 下推到评分 SQL。
  - 分组参数使用逗号分隔的 ID CSV，在 SQL 内转换为 `bigint[]`；不要把数组直接作为文本参数。
  - 不得先查询全部平台、再在 JavaScript 中过滤；该做法只会白白扩大大作用域的扫描和内存开销。
- 自定义作用域不得落入空的计划结果。
  - 同名 profile 必须包含该作用域内的账号变更和候选统计。
  - 自动轮次只能持久化当前作用域的 profile，不能把其他平台或内置作用域一并写入。
- 自动优先级每个终态都要留下可归因证据：查询耗时、查询起止时间、评分快照时间、阻断原因和恢复动作。
  - 查询异常必须写入 failed plan，并保留有界 `scoreError`；不能只返回通用失败。
  - `priority history` 的 `automation_blocked_reasons`、`score_query_duration_ms`、
    `score_snapshot_age_seconds`、`score_error` 和 `recovery_action` 是首轮排查字段。
  - CLI 每轮显示 `query`、`snapshotAgeNow`、`reason` 和 `recovery`。缺失耗时显示为 `-`。
    `snapshotAgeNow` 对应 `score_snapshot_age_seconds`，从快照生成算到本次查看。
    判断执行时快照有多旧，用当轮 `started_at` 与 `score_snapshot_at` 比较。
    Web 调整记录表的阻断原因提示保留 `score_error`。
- 性能验收通过正式只读 broker 固定同一截止时间，逐字段比较全部账号结果。
  - 同时检查实际查询耗时与 `EXPLAIN (ANALYZE, BUFFERS)` 的索引和扫描行数。
  - 不以减少样本、改变评分语义或仅放宽预算替代查询优化。

### 样本陈旧与自动优先级失败的自愈顺序

- 最新样本停滞且多个作用域持续出现自动调整失败时，按同一链路归因，不按平台分别猜配置：
  1. 读取 `scores rank --summary --json --over-api <absolute-http-URL>`，记录 `refreshedAt`、
     `queryDurationMs` 和账号数；完整明细读取 `--json` 的 `accounts`，摘要则读取
     `gradeCounts`、`assessmentCounts`、`currentlyAvailableCount`、`schedulableCount` 与
     `highestScores`/`lowestScores`，不存在顶层 `scopes`。需要具体账号时用 `--account` 下钻，
     不先拉取整组明细。
  2. 按[调度发布复验](#调度发布复验)用 `verify` 查全部启用域。
     仅对异常域下钻快照、计划和优先级历史。
  3. 若历史出现 `score-query-slow-or-unknown`、`score-query-failed` 或查询耗时接近
     `automationSafety.maximumScoreQueryDurationMs`，进入评分 SQL 和大作用域下推检查。
  4. 核对探活事实数量、是否按账号限量、成功/失败事实是否已预聚合，以及平台/分组是否已下推。
  5. 修复代码后运行类型检查、定向测试、全量测试和 `deploy:validate`，再走 owning CLI 部署；
     不直接查询 Sub2API 业务库，不放宽读超时或自动调度预算来掩盖慢查询。
  6. 部署后按发布起点复验自然产生的自动轮次，要求全部成功或明确 `no-change`，
     且查询耗时低于预算。同时确认 `scores rank` 的 `refreshedAt` 前进、样本时间持续更新。
- 自动优先级只有在“查询成功、写入/回读成功、历史无阻断、新鲜样本持续产生”同时满足时才算恢复。
  `planWrite=false` 不等于自动调度关闭；单次 `no-change` 也不等于查询恢复。
- 不把本轮查询变快当成长期修复。必须用完整探活事实规模和全部作用域复验，防止只在 Codex
  或旧样本量下偶然通过。

### 有效做法

- 新增或调整作用域时先核对 owning YAML 的独立功能开关，再检查 V2 状态、业务记录和
  作用域范围；禁止通过旧全局状态推断当前作用域。
- 探活长期出现 `planned=0` 时，先用各作用域的 `accounts idle-probe plan --scope ...`
  比较 `queryDurationMs` 和 `queueDurationMs`，再按作用域执行一次手动轮次；不要把读
  查询超时误判成账号全部不可用。
- 数值探活随机生成两个两位整数相加，容忍首尾空白，去除后只接受纯十进制整数答案；空回答、中间混入非数字、错数、
  拒答、截断、失败或缺失终态均直接判失败，模型名、HTTP 200 和 `ordinaryLogRecorded`
  都不能覆盖语义失败。
- 固定 system prompt 要求只输出一个十进制整数，并明确禁止解释、思考过程、推导、等式、
  Markdown、XML/JSON 标签、标点、单位、前后缀或任何其他文字；解析器继续按严格整数判据执行。
- 评分查询用探活 `requestId`/`clientRequestId` 把上述语义失败改记为可计分错误；成功探活用
  `ttftMs` 覆盖匹配 usage 的 `first_token_ms`，失败探活不产生 TTFT。完整耗时只保留为探活诊断，
  不进入可靠性或速度分。
- 首次启用的验收走[自动空闲探活选题](#自动空闲探活选题)。
- 探活模型选择与成本补齐统一见本参考的作用域探活配置，不另维护候选顺序。
- 生产调度由 Go Temporal worker 执行；评分、池分和优先级分保持独立，所有工作流均带有
  V2 作用域身份。
- Worker 启动时读取每个探活工作流的首事件，比较队列和调度输入。
  输入相同就保留在途探活和原有定时器，避免重启时提前发题。
  读取失败记录作用域并保留运行中的工作流。缺失的工作流照常启动。
  巡检只补缺失的工作流，不反复读取历史。
- 调整作用域探活周期时必须让旧工作流退出并启动带有新输入的工作流，不能只重启业务 API；
  周期字段和全局回退规则见上面的作用域配置条目。
- 详细规则只维护在本参考，skill、UniDesk 入口和项目规格只保留摘要并交叉引用本参考。
- 发布前同时运行 `bun run check` 和 `bun test`；运行时测试只证明行为回归，不能替代严格
  TypeScript 检查。修复类型时补齐领域返回类型和测试夹具边界，不得通过降低 `strict` 或
  排除测试绕过错误。
- 提交收口使用 `git diff --check`、配置校验和部署校验；未归属的并行改动保留在工作区，
  语义归属明确并验证通过后再合并提交。
- 涉及账号写入时先做单账号 plan、mutation 和原生回读，再扩大到批次；把平台、地址、分组和
  模型映射作为同一对账组核对，能在整组受影响前发现字段被重置的问题。
- 页面只展示当前作用域的评分、错误、调整、探活和调度数据；重复的只读计划表不作为第二
  个状态来源，计划 API 仅用于 CLI/API 审计。
- 探活历史查询按作用域功能开关和平台读取，不能用 Codex/Grok 的质量档位过滤掉已启用的
  Claude 记录；读模型首次为空或过期时，应等待后台刷新后按同一作用域再次读取。
- `accounts idle-probe coverage --scope <configured-scope> --window-minutes <N> --over-api <absolute-http(s)-URL>`
  是按作用域核对专用 Key 覆盖的唯一 CLI 入口；coverage 的平台和 eligible groups 必须
  从该作用域 YAML 传入，不能固定查询 OpenAI。短窗口缺失只表示该窗口没有专用记录，需
  同时查看 24 小时 coverage 和账号快照，不能把短窗口缺失当作账号永久无样本。
- 新鲜度告警遇到单作用域 CLI 进程或传输失败时，先区分工具失败与缓存陈旧；只读缓存兜底
  可以避免把健康作用域误报为未知，但不能把旧缓存伪装成本轮刷新成功。
- 轮次摘要使用 `priority history --scope <configured-scope> --over-api <absolute-http(s)-URL>`。
  - 人类输出有界，并披露 `omitted` 与 `displayOmitted`。
  - 失败轮次保留原因与恢复建议。字段口径见[评分查询性能与自动调度](#评分查询性能与自动调度)。
  - 单账号前后值仍使用 `--account`。

### 失败或误判模式

- 首 Token 只证明开始响应，不能证明回答完整、正确或最终返回；上游可以用首包探活信号
  掩盖空回答、错答、尾部卡住和缺失终态。评分使用 TTFT，但成功样本必须继续读取到终态并严格解析答案。
- 不用旧数据库里的 `combined` 或历史标签推断当前作用域；作用域由 YAML、平台和分组共同决定。
- 不把 Temporal 工作流 `running`、传输层 200、作业创建成功或截图文件存在当作业务成功；
  必须等待探活轮次终态、写后回读和账号范围核验。
- 不把通用 API 响应缓存中的旧 plan 当作实时探活计划；plan/history 必须按作用域读取最新
  读模型。记录缺少平台时，先按原生账号平台核对后再修复，不能用 URL 或历史标签猜测归属。
- `in-flight` 跳过属于并发保护，不是账号失败；计划中的未就绪账号不计为成功，普通请求记录、
  `ordinaryLogRecorded` 和持久化轮次终态缺一不可。
- 上游状态码小于等于 0 的传输失败不会进入模板匹配。
  - 不要为拨号超时、连接拒绝或 TLS 失败新增关键词。
- 上游已经写明没有备用账号时，再加关键词不能制造候选。
- 不要把另一个平台的短语、流中断、已写给客户端的包装文案或全局路由失败写进本平台模板。
- 镜像构建上下文若包含其他平台未提交模板，会把那些改动一起发布。
  - 模板热修只带目标平台文件，并且只替换持有规则的 API 进程。
- 旧的逐账号候选扫描会在 Codex 大作用域触发 15 秒读超时，随后把下一次重叠轮次表现为
  skip；修复应保持集合聚合查询与按作用域运行锁，不能通过放宽超时掩盖根因。
- 不要只改 Node 配置解析或只改 Go worker；API 校验、worker YAML 解析、工作流调度和运行
  日志必须一起核对。配置文件通过校验不能替代定时器实际周期的运行面证据。
- API、worker、Web 重启或代理短暂失败先归入运行面证据，与账号上游错误分开调查；未认证
  页面、失效 Cookie 或采集器错误不得作为 UI 业务验收证据。
- 整组没有成本证据时才进入保守尾部，不能把单个缺成本账号直接降到最低优先级；也不能用
  一个分数或一个缓存结果替代其他评分事实。
- 不能把 `eligibleGroupIds` 当成账号绑定分组；这会把探活候选白名单写回账号并污染其他作用域，
  必须使用显式 `bindingGroupIds`，失败账号也不能回退到默认平台或官方地址。
- 不能让一次失败或零值账号结果覆盖同钱包的成功有限余额；失败只更新诊断状态，零值只有在
  成功证据存在时才表示耗尽，页面和优先级计划都必须复用同一额度缓存。
- 页面文件名与同名 JavaScript 冲突时，必须从正式入口验证 HTML 路由和静态资源，不能只验证
  开发服务器上的文件存在。
- 不把全局选号阶段的 No available accounts 当成某个上游账号故障；只有已选账号在上游
  阶段返回该正文时，才使用对应平台模板切号。
- 不要只改历史投影或只改 worker 允许列表。
  - 页面按 `profiles` 过滤。
  - watchdog 会终止不在探活允许列表中的工作流。
  - 两边不一致时，自动轮次要么不启动，要么启动后被页面滤掉。
- 折下验收不要旁路调用 web-probe。
  - `--click-selector` 在等待前点击。
  - 内容展开后，折下表格会离开视口。
  - 使用官方 `--selector` 在 settle 之后裁切。
- 省略 `--account` 时不要把整份 records 打成一个 JSON 字段。
  - 使用 `--scope` 过滤。
  - 人类输出有界。
  - 完整对象使用 `--json`。
- 截图浏览器时区跟随探针宿主，不读取 `monitor.timezone`。
  - 页面时钟可能与中国时间不一致。
  - 核对记录时以 UTC 时间为准。
- 模型同步允许列表未覆盖的平台不会启动定时同步。
  - 未获用户要求时，不要补允许列表或打开 `modelSyncAutomation`。

### 过载扣分与优先级证据

- `error_phase=upstream` 的 overloaded 计入账号可靠性。
  - 可靠性取窗口失败率与最近突发失败率的较大值。
  - 达到 owning YAML 的 `failureZeroScoreRate` 后，可靠性分项为零。
  - 该扣分不依赖切号是否触发。
- 输出已经提交后的流式失败由网关抑制切号。
  - 切号分项只按实际切换计算。
  - 抑制后的客户端错误不能证明模板漏配。
  - 增加关键词不能回放已经提交的响应。
- 人类 `scores rank` 同时显示窗口失败率、突发失败率和有效失败率。
  - 只看窗口失败率会漏掉突发失败已经打满可靠性分项的账号。
  - 账号分、池分和优先级排序分仍不可互相替代。
- 单账号优先级变化使用
  `priority history --account <正整数ID> --over-api <absolute-http(s)-URL>`。
  - 回执只含该账号的前后优先级、变化、模式、分数和失败率。
  - 不返回 `priorities`、请求正文或其他账号。
  - 省略 `--account` 时，`applied` 只证明该轮执行过。
  - `accounts.updated_at` 不是优先级写入证据。
  - 交叉核对使用 `scores rank --account` 与
    `upstream-scheduling-v2 plan --scope <scope>`。
- 原生写入证据只提取 priority 和 account id。
  - 不查询 `request_body` 或凭据。
- 相对脚本路径必须从仓库根目录执行。
  - `Module not found` 表示路径不存在，不表示命令未实现。
- `scores pool-quality` 不带作用域时只读取 Codex。
  - 其他作用域使用 `--scope` 或 `--platform`，取值来自 owning YAML 的已配置 scope。
  - 未知值或两个参数不一致时直接失败。
  - 人类回执打印 `platform`。不能把 Codex 分数当成其他作用域。
  - 新鲜度仍只认该作用域的 `sampledAt`。窗口规则见上文池级大表查询。
- 多作用域截图与折下区块取景见[单页与交互](web-acceptance.md#单页与交互)。
  调整、探活和调度区分别是 `#v2-history-table`、`#v2-probe-table`、`section.automation-section`。
- 含未提交静态页时，不要用 `native start` 发布。
  - 构建与状态目录规则见 [部署参考](../../../docs/reference/deployment.md#compose)。
- 反例：
  - 不查询 `usage_logs.extra`。
  - 用量列是 `input_tokens`、`output_tokens`、`first_token_ms` 和 `duration_ms`。
  - 错误日志的空 TTFT 不证明没有可见输出。
  - 首 Token 只在转发无错误时记录。
  - 不从脏工作区模板推断运行面已经具备某条规则。
  - 关键词只在相同状态码下按子串匹配。
  - 提交模板源码不等于完成同平台全量同步。

## 额度监控交叉引用

- 额度监控的状态、缓存、人民币换算和验收唯一见 [额度监控](quota-monitoring.md)。

## 新上游初始化

- `upstreams create` 在同一个 Temporal 作业中完成账号创建、倍率探测、模型发现与
  `model_mapping` 同步和初始化。
  - 动作参数和 Secret stdin 的共同合同以
    [CLI 工作区合同](../SKILL.md#工作区) 为准；先执行 `upstreams create --help`。
  - CLI 必须显式传入平台、实时解析的业务分组及 `--api-key-stdin`。
    GPT 账号未指定分组时，按[默认业务分组](../../../docs/specs/upstream-management.md#新增-gpt-上游的默认业务分组)选组。
  - 预览不读取 Secret；只有 `--confirm` 才从标准输入读取密钥。
  - Codex 初始优先级与验收见[糖果题提档](#糖果题提档)。
  - 创建所需占位费率来自 owning YAML，省略 `--rate` 后自动探测并回写。
  - 最终费率以排队回读为准，不以创建初始快照或 `detectionOk` 判定。
- 新账号的模型映射同步必须先于切号模板、探活绑定和手动探活执行。
  - worker 复用 `syncModels([accountId])`，只把 `modelSync.results[].persisted=true`
    且存在有效模型的结果计为成功。
  - 模型发现为空、同步异常或回读不一致时保留账号稳定 ID，在 `modelSync` 和
    `warnings` 中披露原因，并把创建终态标为 `partial`；不得静默写成 `ready`。
  - 显式 `upstreams initialize` 只补齐既有账号的模板、私有探活绑定、Codex 强制 Responses
    并执行手动探活，不替代模型映射同步；需要补映射时单独执行 `upstreams models sync`。
- 每个新上游都要配置并核验同平台切号模板及私有探活绑定。
  - 模板仅由 `operations.upstreamManagement.templateFiles` 声明。
  - OpenAI、Anthropic、Grok、DeepSeek、OpenCode、CommandCode 和 Gemini 各自使用同平台模板。
  - 转接 API-key 上游的 pool mode 与临时调度例外只见
    [转接 API-key 上游策略](../../../docs/specs/upstream-management.md#转接-api-key-上游策略)。
  - Codex API-key 额外写入 `extra.openai_responses_mode=force_responses`。
  - DeepSeek 与 Gemini API-key 的探活 transport 固定为 Chat Completions。
  - 其他平台不写该字段；Responses 调用成功不能替代强制模式的字段回读。
- 初始化只保留账号实际业务分组，并增加该账号自己的私有探活分组。
  - 不把 `eligibleGroupIds`、历史默认分组或其他账号的私有分组并入账号。
  - 隔离分组必须处于 active、exclusive，且成员只有目标账号。
  - Secret presence、持久化探活绑定和业务分组必须分别确认。
- 初始化后使用同作用域的普通网关路径执行一次手动探活。
  - 终态同时展示模板、强制模式、隔离绑定和实际探活的核验结果。
  - `verifiedCount` 是配置回读数，`probeVerifiedCount` 是本次请求验证数。
  - 配置或实际探活失败、`in-flight` 跳过时显示 `partial`。
    若仅因没有匹配模型跳过，且其他检查通过，作业可为 `ready`。
    此时单列 `probeSkippedCount`，仍须说明哪些账号没有实际通过证据。
  - 默认状态摘要展示失败账号、模型、HTTP 状态、阶段和错误标记。
    HTTP 200 仍可能在[糖果题](#codex-糖果题轮转和扣分)首轮出现 `unexpected_text`。
    分开报告账号已创建、配置核验和答题结果。先查在途作业或失败原因，勿重复创建。
  - 工作流完成、HTTP 受理和 `skipped=true` 均不能冒充实际探活成功。
- 自动探活继续由目标作用域 owning YAML 的 `features.idleProbe` 控制。
  - 初始化不修改其他作用域开关。
  - 账号终态的 `automaticProbeEnabled` 披露当前自动配置。
  - 需要启用尚未打开的作用域时，先手动通过，再修改对应 YAML 并核对自动轮次。
- 已创建账号补齐或重试，使用同一初始化入口，不重复提供供应商密钥或重建账号：

  ```bash
  bun skills/api2business/scripts/api2business-cli.ts \
    --config config/api2business.yaml \
    upstreams initialize --accounts <id,id,...> \
    --over-api https://api2business.hwpod.com
  ```

  - 先看预览，再追加 `--confirm` 提交。
  - 用 `upstreams status --id <workflow-id>` 和同一个绝对 URL 查询终态。
  - 已存在账号复用稳定 ID、私有分组和探活 Key；不重置优先级、钱包、业务分组或池模式。
  - 单账号失败保留其 ID 和错误，其他账号继续执行；完整详情使用 `--json`。
- 原生账号写入使用 bulk merge，保留 API Key、base URL 和其他现有字段。
  - 所有平台都从排队查询回读，不猜测为 Codex。
  - 新增业务分组同时核对作用域候选白名单及优先级计划覆盖。
  - 自动优先级可能改写创建占位值，初始化不得把它改回。
- 有效经验：将配置、无缓存回读和实际请求分别记录，并通过同一入口补齐。
- 无效经验：只执行 Responses 探活就声称强制模式已开启，或在隔离时并入默认业务分组。
  - 遇服务更新期间的 502，先检查生命周期状态与原工作流，再决定是否重试。
  - 不因短暂接口失败重建账号、读取供应商原始密钥或手写管理请求。

## QQ 渠道上游发现与零余额复活建议

- 每两小时巡检读取已授权 QQ 归档中的近期私聊和群聊，寻找新上游、试用额度、充值活动、
  零余额账号复活、供应商维护和 API 可用性线索。
  - 先执行 `bun scripts/cli.ts messages sources`，再按北京时间窗口使用
    `messages search --platform qq --since ... --until ... --keyword ...`。
  - 关键词至少覆盖上游、API、额度、余额、充值、试用、Key、供应商名称和目标模型；有精确会话时
    使用稳定 `--chat`，并沿 `next_command` 覆盖结果。
  - 不连接 QQ、不发送聊天、不绕过授权，也不把聊天中的链接或附件直接当可信软件运行。
- QQ 消息仅作为发现线索，不是价格、容量、安全或可用性的最终事实。
  - 必须保存稳定消息 ID、会话、发送者、时间、原始正文摘要和链接。
  - 优先通过供应商官网、官方文档、公开价目、服务状态页或可复查 API 核验；无法核验的内容明确标未知。
- 新上游候选建议至少给出：
  - 供应商与入口、兼容模型和协议、公开价格、试用额度、充值/结算方式、地区与认证限制；
  - 当前池缺口和预计替代价值、最低试验范围、探活方案、限流/并发/稳定性风险、退出和回滚条件；
  - 是否已有重复账号、共享钱包或同一供应商入口，避免重复接入。
- 零余额上游复活建议至少给出：
  - 账号稳定身份、平台、最新成功零余额证据、历史质量、模型覆盖和当前调度状态；
  - QQ 线索中的充值/活动/维护信息与官方核验结果、最小充值或试用额度、预计使用时间；
  - 复活后的同平台模板、探活、模型同步和自然流量验收步骤。
- 不直接购买账号、充值、提交供应商凭据或创建未获批准的上游。
  - 明确可执行且无歧义的低风险内部准备可先完成；付款、采购、充值、主体授权和新增外部凭据必须请示。
  - 候选建议去重后写入两小时巡检报告或独立决策邮件，说明推荐、成本、收益、风险和决策点。
- 未发现合格线索时明确写“本窗口无新增可核验候选”，不能编造供应商或把广告宣传当已验收能力。

## Responses 断流归因

- 先精确匹配用户 ID，再关联请求分组、模型、上游账号和时间。
  - GPT 请求进入 Grok 分组导致 `model_not_found` 属于分组不匹配。
  - `account_id` 为空的路由失败不能归因到某个已选上游。
- Codex 报 `stream closed before response.completed` 时核对 Responses 终态。
  - HTTP 200、`[DONE]` 和用量记录不单独证明 `response.completed` 已送达。
  - 零 token、短耗时和重复请求是异常线索，不单独等于失败。
  - 同时核对完成事件、客户端断开状态与上游错误。
- 用量记录与系统日志可能使用不同请求身份。
  - `usage_logs.request_id` 的 `client:` 前缀关联系统日志
    `extra.client_request_id`。
  - 系统日志自己的 `request_id` 用于网关内部请求链。
  - 不因两个字段不相等就断言日志缺失。
- 模型同步读取供应商模型列表，不按单次 LLM 请求成败删模型。
  - 读取失败或空列表不写入旧映射。
  - 成功返回的非空列表会替换该账号映射，供应商返回不完整列表仍需单独调查。
  - 变更数量不能证明指定模型被删除；核对账号、前后映射与用户报错时间。
  - 单账号变化不能替代目标分组整体模型覆盖情况。
- 需要有界自定义取证时，使用 Api2Business skill 的 `reads query`。
  - 复用已有只读 broker 请求字段与单连接队列。
  - 只读取必要诊断列，避免凭据、完整请求正文和用户隐私。
  - 默认输出包含投影行；行数摘要不能代替正文，完整对象才使用 `--json`。


## 不提供语音服务

- 网关准入和质量统计共用“不提供语音服务”的业务边界。
  - 语音、实时语音、TTS、STT、转录和 Whisper 模型请求不参与质量评分。
  - 判定使用请求模型、实际模型、上游模型和语音入口，不匹配用户提示词。
  - 账号分、池级分、充值历史质量和固定窗口巡检均排除这些样本。
  - 原始错误继续可查；历史费用仍按实际用量记账，不因排除评分而抹除。
  - 不为不提供的语音能力增加切号模板或停用上游账号。
  - 排除规则变更后，按[调权复验](#调权复验)刷新一次。
    - 必须跟踪原 workflow 到成功终态，再核对全部作用域的新 `sampledAt`。
    - 同时核对池级分、错误明细和页面；固定时间重放不能替代持久化新样本。
    - `observability verify` 经正式 broker 验证真实池级 SQL 的语音排除与去重边界。
- Api2Business owning YAML 的 `sub2api.gatewayServicePolicy` 声明模型准入策略。
  - `denyAudio: true` 开启非语音白名单收敛。
  - `requiredModelsByPlatform` 声明预期提供的精确模型名。
  - `excludedGroupIds` 按精确分组 ID 声明由自身维护准入设置的分组。
    这些分组不进入写入计划；保持同平台目录来源和其他组规则不变。
  - 策略只控制准入，不表示该模型在每个上游都能调用成功。
- CLI 使用 `gateway service-policy --over-api <absolute-http(s)-URL>` 预览。
  - 加 `--confirm` 提交异步作业，再用 `workflow status --id <workflow-id>` 查询。
  - 完成后再次预览，`changedCount=0` 才表示当前分组已收敛。
  - 模型目录从排队读取的账号映射键和现有分组目录生成，不读取凭据值。
  - 同平台共用非语音基础目录，禁止直接采用 `*` 等通配映射作为服务白名单。
    [订阅模型退役](#订阅模型退役)按明确分组从合并后的目录扣除。
  - 原生写入只修改 `model_allowlist` 和 `allow_live`，通过排队读取逐组确认。
  - 策略拥有这些分组的非语音准入目录；费用、分组归属和账号凭据保持原值。
- 模型同步完成和定期池级采样会执行相同收敛路径。
  - 新增文本模型会从账号模型目录进入白名单，语音模型继续排除。
  - 不只删除模型列表条目；必须启用原生分组 `model_allowlist` 才能拒绝请求。
  - 普通 OAuth 导入的默认映射不包含语音模型。
- 无模型名的独立语音接口由 owning public-edge 路由直接返回 `403`。
  - 包含 `/audio`、`/tts`、`/stt`、`/custom-voices`、`/realtime`、`/live` 及其 `/v1` 别名。
  - Codex `/backend-api/codex/realtime` 同样关闭。
  - 路由真相在 UniDesk `config/platform-infra/sub2api.yaml` 的 active public-edge 配置。
  - 准入白名单检查模型名；不能把它描述成通用请求正文或模态过滤器。
- Sub2API 原生字段、拒绝时机和版本核验依据见
  [Sub2API 模型准入资料](https://github.com/pikasTech/unidesk/blob/master/.agents/skills/docs-sub2api/references/model-admission.md)。

## 订阅模型退役

1. 查[官方 Codex 说明](https://learn.chatgpt.com/docs/models#deprecated-codex-models)
   区分 ChatGPT 登录的订阅与 API Key。核对精确模型、分组、成功用量与上游映射。
   供应商 410 停服、模型降级与官方退役分别处理。
   旧站停服时先核对主机、其他上游覆盖和暂停后是否仍然报错。
   不向公告中的新域名转交旧凭据。优先级尾档仍可能收到请求。
2. 在 Api2Business 固定工作区，使用 `config subscription-retirements --file <JSON>`
   预览，再加 `--confirm`。输入整体替换 `sub2api.gatewayServicePolicy.subscriptionRetirements`。
   `groupIds` 为已核实的 OpenAI 订阅分组，不能与独立维护的分组重叠。
   `models` 按完整模型名匹配，忽略大小写，不匹配前缀或通配符。
   替代项必须可见，不能同时退役或与必需模型冲突。以下仅为格式示例。

   ```json
   {"groupIds":[2],"models":{"gpt-5.5":"gpt-6.3-astra"},"edgeConfig":"/root/unidesk/config/platform-infra/nginx.yaml"}
   ```

   `edgeConfig` 可选，后续省略保持原值。读取
   [NC01 热更新目录](https://github.com/pikasTech/unidesk/blob/master/.agents/skills/unidesk-nginx/references/operations.md#配置路由)
   并只渲染公开模型对。成功、鉴权失败、无关 404 与流式正文均透传。
   改名、清空和撤销也走本命令。清空传 `{"groupIds":[],"models":{}}`，移除提示钩子。
3. API 热加载后用 `gateway service-policy --over-api <URL> --json` 核对
   `subscriptionRetirements`、逐组移除项和 `changedCount`。
   有变更时加 `--confirm`，跟踪原 `workflow status --id <ID> --over-api <URL>`，
   再预览到变更数为零。模型同步和池级采样复用同一过滤。
   撤销时按仍有依据的基础目录恢复。若独立开启退役且关闭非语音收敛，
   仅从已有精确白名单删除指定项，恢复须核对各组的原清单。
4. 原生准入在鉴权后、调度前执行，不替换模型。启用提示的 HTTP 入口返回 404，
   OpenAI 错误保留 `model_not_found`，说明退役和替代模型。
   直连原生入口与 WebSocket 按原生协议拒绝。不能把探活 200 当作拒绝验收。
   先把已有就绪隔离组单独列入退役策略，再执行
   `gateway verify-retirement --account-id <账号> --model <旧型号> --over-api <URL> --json`。
   确认目录已隐藏、替代项可见、Responses 和 Chat Completions 均正确拒绝，
   用请求标识查无上游与计费。改为正式组并再次核对隔离组已恢复。
   规则由 owning YAML 和项目命令维护，勿手改边缘生成文件。

## 调权复验

1. 按[用量毛利](../../../docs/specs/user-usage.md#用量毛利)核对售价、分组实扣和上游成本。
   用同批账号试算候选权重，比较排名、可用容量和单位成本。
   排名变化只说明调度倾向，实际节省要用成交请求核算。
2. 分阶段调权，每次回读配置、调度计划及首轮实际写入的账号优先级。
   用[技能入口](../SKILL.md#领域操作)的等待命令一次提交全池采样。
   `--scope` 只选回读范围。其他作用域用 `scores pool-quality` 分别读取，避免重复采样。
   超时沿原工作流 ID 查询。已完成但回读过旧时只重读报表。
3. 核对作用域、采样时间及统计窗口。用生效前后等长窗口比较请求量、
   单位成本、失败率、首包延迟和质量分。
   滚动窗口仍含旧请求时注明重叠范围，待窗口移出旧样本再归因。

## 经营库连接隔离

- 经营库普通查询和业务单条写入使用 `api2business-operations-main`，最多 2 个连接。
  钱包历史与优先级历史共用独立的 `-history` 只读池，最多 1 个连接，
  避免批量历史刷新占满收支、审计和健康检查所在的主池。
  平台质量曲线只取各采样的时间、评分、失败率和首字延迟。
  仅最新一点读取参与账号与全部统计。错误列表已有截止时间时跳过采样查询，否则只读最新时间。
  费率只读事务使用 `-rates`，最多 2 个。批量写与响应缓存写事务使用 `-mutations`，最多 1 个。
  缓存正文写入不占用主池的页面读取连接。仅在提交后采用数据库返回的状态、头、正文和时间，
  不重放提交状态未知的写入。失败保留旧快照，当前刷新明确报错，见[连接隔离测试](../../../src/operations-pools.test.ts)。
  `-observations` 独占 1 个连接写[观测记录和心跳](../../../docs/specs/operational-observability.md)。
  以上事务和观测池按需建立。`-priority` 独占 1 个连接持有调度锁。每个实例合计最多 8 个常驻连接。
- [模型同步历史](../../../src/model-sync-history.ts)先对轮次分页，再关联账号。
  页内所有轮次、账号和总数共用一个查询快照。空轮次、账号原序和字段形态见
  [历史分页测试](../../../src/model-sync-history.test.ts)。
- Bun 1.3.13 的[连接排队实现](https://github.com/oven-sh/bun/blob/bun-v1.3.13/src/js/internal/sql/postgres.ts#L850-L932)
  在高并发下可能把普通语句分给正在执行事务的连接。显式调用 `reserve()` 也能复现。
  超时或断连只回收受影响的池。用 `generation`、`historyGeneration`、`rateGeneration`、`observationGeneration`
  分别定位主池、历史池、费率池和观测写入池的回收。读取失败日志含时间、池、耗时、调用位置和错误类别。
  `reads status` 的 `operationsDatabase.reads` 按池展示受控查询的在途数、峰值、
  结束数、失败数、最老在途时长和已结束最大耗时。耗时含驱动等候，每次重试单计。
  计数从 API 启动时开始，不含业务写入。读取这些统计不会在数据库中新增查询。
- 主池有业务在途且短健康检查超时时，用历史池异步读取一次数据库活动汇总。
  同时最多一次采样，不增加连接、轮询或连接回收。失败只记录固定错误类别。
  `reads status` 的 `operationsDatabase.lastPressure` 和
  `operations-database-pressure` 日志记录本实例的在途数、连接代次与采样耗时。
  `counts` 汇总同库同角色同应用名的全部主池，含空闲、事务空闲、执行、等锁、
  等 I/O、客户端读写等待和其他活动数量，不读取语句、地址或用户参数。
  采样期间换池或等待较久时，结合 `sameGeneration` 和耗时判断，单次快照不能定因。
- 升级驱动时，在隔离 PostgreSQL 并发执行费率读、失败的批量写和普通观测写入。
  复查数据库实际留存行数、锁连接和旧进程号。测试见
  [并发事务](../../../src/operations-pools.test.ts)和[连接恢复](../../../src/operations-store-recovery.test.ts)。

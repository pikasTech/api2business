# 记账与核算

- 金额统一记录币种、发生时间、业务类型、对象和来源证据。
- 采购成本、上游充值、退款和手工收入使用独立流水，不覆盖历史事实。
- 退款绑定原采购范围并冲减采购成本。
- 上游剩余额度作为期末资产，不把全部充值直接视为当期消耗。
- 综合成本缺数据时仍计算已知部分，同时返回 warning 和缺失字段清单。
- 经营核算按日汇总收入、已耗采购、退款、待履约和期末资产。
  用户用量面板按扣费估值，不能作为现金流水入账。
  折算、缺失成本估算和完整率提示只见[用量毛利](../../../docs/specs/user-usage.md#用量毛利)。
- 修正流水使用冲正或调整记录，不静默改写既有交易。

## 自然日核算

在 Api2Business 仓库根执行。只查当天可省略 `--day`，日期按监控时区计算。

```bash
bun skills/api2business/scripts/api2business-cli.ts profit daily --day YYYY-MM-DD \
  --over-api https://api2business.hwpod.com --json
```

- 先看 `window`、`dayComplete` 和 `asOf`。今天只报截至该时点的金额。
  已结束日期从当地零点算到次日零点，不含终点。无需分查各账本拼算。
- 看 `warnings` 和 `replay.warnings`。若 `replay.complete=false`，
  列出 `rollbackFailedEvents`，说明待履约成本可能受影响。
- 支付宝按已完成订单实付计。微信与榜单使用相同的[入账核对规则](../../../docs/specs/user-usage.md#用量毛利)。
  `wechat.credited` 和 `reversed` 保留原额度，`freeUnits` 列出独立零实付额度。
  `revenueCny` 取折算后的净额，`estimatedAdjustments` 是其中估算笔数。
  缺价时看 `wechat.missing` 和 `wechat.knownCny`，仅列可计价部分。避免重复录入手工收入。
- `procurement` 保留每个钱包的期初基线、上涨时刻、净增和当时估值。
  按变动结束点的来源时间归日。预付钱包每次余额上涨按净增记充值。
  固定包月的套餐额度重置按[用量毛利](../../../docs/specs/user-usage.md#用量毛利)处理。
  已登记采购按同钱包同日最接近的金额逐条匹配，一笔上涨只替换一次。
  匹配关系为估算，逐笔核对 `registeredCny`。未匹配的登记与上涨分别纳入采购。
- `cashGrossProfitCny` 从收入中扣现金采购等支出，采购退款冲减支出。
  `operatingGrossProfitCny` 按钱包余额下降估算上游消耗。
  资本变化为采购减消耗，允许为负。`adjustedProfitCny` 再扣待履约成本变化。
- 核对 `procurement.coverage` 的充值钱包数、有效采样数、缺少采样和缺期初的钱包。
  缺期初时不猜首笔变动。已登记且全天无成功采样时暂按登记金额计消耗并告警。
  上涨段并发消费无法从净增中还原。报告不回写任何流水。
- 数据库汇总行缺失或金额非法时，按错误中的日期和字段定位。
  微信缺价或钱包采样读取失败时命令非零退出，保留已知分项，三项利润留空。
  区分查询失败与查询成功但缺少采样，两者都要说明影响范围。

## 优惠与微信入账自查

- [ ] 留客优先且允许让利时，先核实客户是想控制预算、试算用量还是准备停用。
  查旧优惠、实际使用的分组和最近扣费，按相同用量给出新增让利和毛利变化。
  只问建议时不改价、不改账、不代发承诺。
- [ ] 分开核对分组倍率与到账额度。前者已计入实扣，后者会改变每单位余额的实付成本。
  例如实付 100 元，原可得 400，另送 10%，合并到账按 440 记一次。
  若分两次入账，分别记 400 对应 100 元、40 对应零元，避免重复算钱或重复打折。
- [ ] 对照微信收款、约定、冲正和到账记录，按用户、入账 ID、额度和时间核实。
  一笔款可以拆成多笔到账，同刻同额也可能是不同交易。仅有报价不能认作收款。
  例如固定 200 元到账 900 的惯例仅适用于已核实的用户和生效范围。
  按惯例或比例推算的金额保留估算标记。规则见[用量毛利](../../../docs/specs/user-usage.md#用量毛利)。

按业务时间给出起止日期或带偏移的 ISO 时间，含起点、不含终点。省略时区按榜单时区。
只需汇总时去掉 `--affected-only`。核对候选文件可在同一条命令追加 `--file <json>`。

```bash
bun skills/api2business/scripts/api2business-cli.ts observability funding \
  --start 2026-03-01 --end 2026-04-01 --affected-only \
  --over-api https://api2business.hwpod.com --json
```

- [ ] `source=local-config` 使用本机配置，`preview` 使用只含 `wechatPricing` 的候选对象。
  两者均只读。默认不列个人明细，按需加 `--include-records` 展开全部，勿提交真实数据。
  `--affected-only` 仅列估算、缺价和绑定不符，汇总仍覆盖整个窗口。
- [ ] `matched` 含已绑定的估算，不能与 `estimated` 相加。看 `freeUnits`、`missing`、`mismatches`。
  缺价或绑定不符时非零退出。缺价时 `knownCny` 只含可计价部分。
  零冲突只说明窗口内读到的记录未发现绑定冲突，仍须核对收款证据。
- [ ] 获授权后只变更约定范围。分组调价从 Sub2API 回读用户、分组和倍率。
  需要校准入账时用 `config economics --file <json>` 预览完整对象，确认写入才追加 `--confirm`。
  按[生命周期](../SKILL.md#生命周期)重启 API 后，从正式入口[复核毛利](#毛利复核)。
  若同时调整采购价或排序权重，还要核对账号归属与调度计划。
  候选试算不证明线上生效。缺少调价后的用量时，节省金额只能标为试算。

## 毛利复核

- [ ] 用户问现价、利润率或是否亏损时只读试算。保留现行倍率，不能把目标毛利反推值写回。
  例如线上是 56 倍时，按 56 倍下的实际扣费核算，不能再乘一次，也不改成 2 倍。
  分别核对输入、缓存读写、输出的数量、售价和供应商价。
- [ ] 区分固定订阅费、已含额度的新增成本和按量采购。
  按[用量毛利](../../../docs/specs/user-usage.md#用量毛利)处理未分摊月费。
  按[报告标识](../../../docs/specs/upstream-management.md#上游与号池的报告标识)列上游和号池。
- [ ] 按[探活归属](../../../docs/specs/user-usage.md#探活归属与计价)复核。
  从折算收入中各扣一次客户供应商成本和探活成本。个人自用另列。
  IQ Test 明细不再扣一次，监控补款不算采购。查涨幅用[探活前后对比](observability.md#探活前后对比)。

在仓库根执行一次。默认 7 天，长窗口用 30 天。只看汇总时省略 `--check`。

```bash
bun skills/api2business/scripts/api2business-cli.ts observability margin --days 30 --check \
  --over-api https://api2business.hwpod.com --json
```

顶层金额沿用榜单日期。`window` 包含尚未结束的今天。
对照 `window.baseline` 和 `window.salesAdjustmentCny` 看收入调整合计。
按[用量毛利](../../../docs/specs/user-usage.md#用量毛利)核对重置卡。
先看 `window.resetRecords`、`resetUnits`、`resetCny` 和 `resetFallbackRecords`。
收入已扣返还，勿再扣。用 `salesAdjustmentCny + resetCny` 单看充值单价影响。
用 `--include-records` 对照 `resets` 和 `points`，包括只有到账没有消费的日期。
排查笔数差异时核对到账时间、销售身份和成功订单，不用发卡数或活跃人数推算。
`--check` 在一次响应内逐日复核，仅返回汇总和 `reconciliation`。
要查看差异明细，用 `--include-records`，已包含核对，无需再跑一次。
核对不通过或成本读取失败时退出非零，按 `error` 中的日期、字段或失败区间定位。
采购端按[固定窗口巡检](observability.md)取证。仅查销售毛利无需逐账号拉取采购报告。

### 跨窗口金额自查

- [ ] 先看业务日、截止时刻、身份筛选、笔数和扣费额。进行中的今天有新增时，
  选同一完整日或固定样本复测。不同时间的总额不能直接归因为调价。
- [ ] 按[用量毛利](../../../docs/specs/user-usage.md#用量毛利)看缺价和估算。
  `detectedProfitCny` 仅含实测倍率的销售。`sameDayCostCny` 已计入缺价估算。
  核对通过不代表所有单价都已实证。
- [ ] 对比巡检和毛利时，以同一天的 `knownCostCny` 对 `probeKnownCostCny`。
  汇总看 `window`。计入毛利的 `probeCostCny` 已含 `probeEstimatedCostCny`，
  核查调差 `probePriceAdjustmentCny` 也已入账，不另加。
  笔数相同仍有差额时，先查合约价、钱包估值笔数和核查规则。
- [ ] 仅在修改计价、缓存或分段逻辑时，用同一批请求对比短窗、长窗和增量。
  用真实数据库驱动覆盖预编译开关、冷暖缓存、失败区间、零成本和降价边界。
  保留负毛利，核对失败退出码、可用结果和下一步定位信息。

## 历史成本核对

- Codex 与 Grok 的全历史成本使用去重后的当前与归档账号集合。
  按账号索引匹配用量，保留没有用量的采购记录。
  手动查看时在同一个只读事务核对。
- Grok 自动采样当前号池时，超过一周的历史按 UTC 零点分成至多七天的区间。
  每段单独进入原队列，完成后让出连接。金额、时间戳和计数保留数据库精度。
- 每段使用独立读快照，只在本轮合并。最后按当前账号名单、历史条数和时间戳摘要核对，
  异常账号重新读取全量。原地更正金额而保留时间戳时，已读段的更正可能下一轮才可见。
  需要同一快照时用手工复核。任一段失败不发布残缺结果。
- `oauth-history-sample` 记录阶段、操作次数、排队和查询耗时、最长一次查询与整轮时间。
  对照[分段读取](../../../src/oauth-history.ts)与[边界测试](../../../src/oauth-history.test.ts)。
  查询只在本次只读事务关闭 JIT 并将随机读取代价设为 2。
  计价和账号边界见[查询计划对照](../../../src/oauth-economics-query.test.ts)。
  切换号池与首屏耗时见[网页首屏性能](../../../docs/specs/operational-observability.md#网页首屏性能)。

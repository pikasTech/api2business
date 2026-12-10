# R326 两小时巡检完整记录（北京时间 2026-12-10 22:39:28–2026-12-11 00:39:28）

## 窗口与结论

- 窗口使用半开区间 `2026-12-10T14:39:28Z–2026-12-10T16:39:28Z`；自动任务为 `job_a79e75ca-8357-4780-b375-e43fc953a1ba` revision `109`，活动 run 为 `run_320b7c5f-8c99-4570-b9b0-4042c3f4524b`。
- 固定运行配置为 `internal_code_session`、`deepseek`、`deepseek-v4.1-flash`、`high`、`7200s`；下一轮计划为北京时间 02:38。
- Sub2API 原始 `2390` 请求，排除 Luna `8` 条后为 `2382` 请求；成功 `2344`、失败 `38`、成功率 `98.4047%`，高于严格 `95%` 目标。
- Sub2API TTFT P95 `12987.1ms`，低于 `30000ms`；TTFT 缺失 `0`、请求 ID 缺失 `0`，source coverage `complete`。
- Api2Business 同窗 `580` 请求、`0` 个 5xx，非 5xx `100%`，P95 `996.9ms`；管理面覆盖 `7200/7200s`，broker 单连接、队列 `0`、query timeout `0`。
- 两系统 SLO 均达标，本轮没有新增公共运行面事故；探活成本超日预算属于成本治理项。

## 真实错误与修复

- 本窗去重错误 `41` 条，其中客户可见 `5` 条；DeepSeek 内部管理员测试错误不得计入客户影响。
- `2556ea4a-...`、`1ee9143f-...`、`e2d98eec-...` 三条 502 的提交阶段为 `upstreamErrorResponseAlreadyWritten=true`，网关已经写出响应，不能靠切号补救。
- 精确 502 模板存在；`upstreams template --check` 返回 `targetCount=216`、`verifiedCount=216`、`misalignedCount=0`、`skippedCount=0`，不继续添加同类关键词。
- 客户可见 400 共 `3` 条，均为账号 `1499` 承接 `gpt-6.2-sol` 时的上游参数校验失败，属于请求形状问题，不应创建通用 400 切号规则。
- DeepSeek 未恢复 429 共 `32` 条，均来自 `OFM 免费模型管理员测试`，`internalIdentity=true`、`customerVisible=false`；其中账号 `1624` 的 shared-outlet `lane_locked` 3 条，routing `rate_limited` 29 条。
- 已修复 `src/error-diagnose-database.ts`：chain 投影的 `customerVisible` 增加 `NOT internal_identity`，并为管理员内部身份补测试；定向测试 `7/7`、类型检查、deploy validate、diff check 均通过。
- 提交 `1ed32c4df0cbe886a3f6b8134c8690bc135b8e46` 已推送 Api2Business `master`，从相同提交树构建并替换唯一 L1 API/worker；API/worker healthy、生产 `/health` 与 Web HTTP 200、`deploy:verify` `12/12` 通过。
- 发布后同一管理员请求链 `6a6d43bb-...` 回读 `customerVisible=false`，聚合与 chain 口径一致；没有改路由、评分、余额或探活频率来规避缺陷。
- 发布后 `16:36–17:11Z` 观测查询因结局时刻超前返回 HTTP 400；该次仅作无效探测，不据此推断健康或故障。

## 四作用域与供给

- Codex：`ready/complete`，池分 `95.6/A`，85 账号，可调度 58、当前可用 54；最近自动优先级变更 `12/12` 并验证 `12/12`，无 score error 或 recovery action。
- Claude：`ready/complete`，池分 `98.8/A`，26 账号，可调度 23、当前可用 23；最近优先级变更 `4/4`。
- Grok：`ready/complete`，池分 `89.4/B`，12 账号，可调度 8、当前可用 6；最近优先级变更 `4/4`。
- DeepSeek：`ready/complete`，池分 `98.2/A`，14 账号，可调度 5、当前可用 5；最近优先级 no-change。
- 四个作用域的 snapshot reconciliation 均为 `matched`，`mismatchCount=0`；Codex 的 cache 与 V2 投影对账亦完整。
- 消耗停滞扫描 `218` 账号：healthy `9`、consumption-stalled `37`、watch `160`、demand-insufficient `10`、excluded `2`，alerts `28`；强触发钱包 `0`，不升级为用户事故。
- 充值候选 `43`，推荐 `2`，低余额 `12`，余额耗尽 `30`，计费耗尽 `1`；`recommendedCount=2` 不表示两个钱包都可执行充值。
- `flow-node.com` 关联 4 个账号，余额 `$5.95947654`，采样源账号 `1495`，最近成功采样 `17:07:32.960Z`，fresh；账号 `1496` active、可调度、`A/92`。
- `flow-node.com` 最近 24 小时 `58` 条记录、0 缺失、实测 `¥1.699911765`；完整日成本包含 `12-04 ¥2.21336235`、`12-07 ¥3.70308801`、`12-08 ¥2.190485925`、`12-10 ¥1.699911765`。
- `flow-node.com` 未来 24 小时预算 `max(完整日日均、完整日峰值、最近24小时实测) × 1.25 = max(2.21336235, 3.70308801, 1.699911765) × 1.25 = ¥4.6288600125`。
- `api.tryai.chat` 关联 6 个账号，余额 `$0.47514259`，换算人民币 `¥0.0237571295`，fresh；最近 24 小时完整覆盖但真实消耗 `0`，仅作低置信度一般储备。
- 账号 `1604` rapidapi Gemini 为 `billing-depleted`、不可调度、质量 `D/63.3`、近窗 79 请求、API 用量 `$3.8043645`；无 `walletKey`，不进入钱包去重充值表。

## OpenCode 与 CommandCode 三窗口

- OpenCode Go 本轮探测目标 `12` 个账号，5 小时与周均可读 `12/12`，月度可读 `12/12`；这 12 个不等于整个 `opencode_go` 平台全部 29 个候选账号。
- OpenCode 5 小时剩余百分比合计 `1200%`，最低 `100%`，最早重置 `2026-12-10T22:07:46.016Z`；周剩余合计 `1159%`，最低 `59%`，最早重置 `2026-12-14T00:00:00Z`。
- OpenCode 月度剩余合计 `1%`，最低 `0%`，低额度警告 `12/12`；最早重置 `2026-12-12T07:33:49Z`，因此当前周期月度额度受限。
- OpenCode 可调度账号为 `4/12`（`1621`、`1622`、`1644`、`1645`）；其余不可调度原因保留原运行面状态，不能把 5 小时/周百分比并入可承流额度。
- CommandCode 目标 6 账号，5 小时、周各可读 `2/6`、unknown `4/6`；月度状态 `6/6` 可读但统一百分比 unknown，0 个低额度警告，6 个账号均可调度。
- CommandCode 可读的 5 小时额度为 `2 × 100%`，周额度为 `2 × 100%`，均无 resetAt；未知窗口保持 unknown，不填零。
- CommandCode `1583` 五小时 `$14/$14` 100%、周 `$35/$35` 100%、月 credits `0.069224673`；`1584` 为 `$14/$14` 100%、`$35/$35` 100%、月 `0.0318202556`。
- 其余 `1556`、`1579`、`1580`、`1581` 月 credits 为 0、状态 `low`，5 小时与周为 upstream missing window。

## 探活成本

- 读取时间 `2026-12-10T17:16:21.804Z`，时区 `Asia/Shanghai`；评估日 `2026-12-10` 为完整自然日、覆盖 `100%`，成本 `¥5.592163`、basis `exact`。
- 日预算 `¥5` 已超过；近七日中位基线 `¥4.745558979775`，趋势阈值 `¥7.118338`，成本未超过趋势阈值。
- 今日主要分布：OpenAI `¥2.237678`、Anthropic `¥1.650936`、Grok `¥1.188693`；请求 `12878`。
- 本轮读取的七日评估桶已知成本合计约 `¥25.848`，其中 12 月 9 日仅按已知记录展示；已知成本口径只用于成本管理，不与真实用户供应商成本混算。
- 优化建议：降低非关键探活频率 20%，估算节省 `¥1.118433`；缓存命中提升 15%，估算节省 `¥0.838824`；缩短 Prompt 10%，估算节省 `¥0.559216`；这些选项可能重叠，不能直接相加。
- 今日已完整，12 月 11 日部分日只作展示，不与完整日预算直接比较。

## 今日用户用量与 QQ

- 今日用户用量窗口 `2026-12-09T16:00:00Z–2026-12-10T17:10:00Z`（北京时间 12 月 10 日 00:00–12 月 11 日 01:10），排除管理员、内部监控、探活身份和 `test_user`。
- 汇总为 `40` 个去重活跃用户、`7377` 条去重请求、输入 `125109004` token、输出 `4016820` token、API 美元 `888.4823779852`；broker 队列 `0.1ms`、查询 `63.1ms`，仅返回汇总，不含用户身份或请求明细。
- QQ source `qq-main` READY，索引 `ready`，lock 已释放，sync completed/unchanged；同窗宽关键词 AND 查询终态 `complete=true`、matched `0`、export 0 bytes、coverage_degraded false。
- QQ 零命中只表示本轮查询没有命中，不推断历史无消息或没有外部上游线索。

## 充值计算与边界

- 钱包余额来自同一轮 `17:07:25Z–17:08:13Z` 采样和 `upstreams usage-cache` 读取，共享钱包只计一次；freshness、余额、源账号与观测时间均保留。
- `flow-node.com`：当前余额 `¥5.95947654`，24 小时实测 `¥1.699911765`，未来预算 `¥4.6288600125`，建议 `¥8.00–¥12.00`。
- `api.tryai.chat`：当前余额 `¥0.0237571295`，24 小时实际 `¥0`、完整覆盖，未来预算 `¥0`，建议 `¥5.00–¥10.00`，并明确近期需求真实性待核实。
- 真实供应商七日成本记录覆盖 `99.93780862933198%`，已知 `¥3416.166207171259`，缺失 `167` 条；报告不输出完整总成本或续航保证。
- 本轮不自动充值、不采购账号、不修改上游余额、路由、评分或用户账务；只提供建议。

## 运行与摩擦

- Api2Business 主工作区在本轮修复后干净，HEAD 为 `1ed32c4`，远端 `origin/master` 与本地一致。
- 发布后用同名镜像替换 L1，没有创建并列业务实例；最终运行面为 `https://api2business.hwpod.com`。
- 一次发布后观测窗口被运行面正确拒绝，原因是 end 在 future；按无效探测处理，没有重试或伪造数据。
- OpenCode CLI 列表页不提供三窗口额度，改用 `upstreams usage-cache --summary` 与终态 `upstreams usage` 完成；原始列表只作目标账号和可调度状态证据。
- QQ 同窗查询先做 AND 查询，后按 usage-cache 与 source READY 复核；零命中不升故障、不推新上游。
- TaskTree owner receipt 绑定返回 `owner_session_not_found`，随后 replacement dispatch 被单 writer 门禁拦下；不绕过门禁，不伪造 receipt 或 final checkpoint。

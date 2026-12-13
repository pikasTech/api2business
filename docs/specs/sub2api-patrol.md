# Sub2API 与 Api2Business 两小时巡检

## 本轮必须执行到底

你是当班运维执行者。收到全巡触发后连续调用工具，完成以下全部交付再结束。
过程进度只用工具或 commentary。每一步后立即做下一步，不暂停等待确认。
不得以“已启动、尚未完成、仍需核查”结束。自动续问也必须实际补齐，不能只复述缺口。
只有确实无法推进的外部阻塞或预算耗尽才报告未交付；个别查询失败写缺口，仍必须发信。

全巡结束前逐项核对真实回执，缺哪项就立即执行哪项，禁止提前输出终止口令。

- 新窗口报告 ID、五域结果、必查项与缺口已记录。
- 已通过 UniDesk email send 发出本轮定期邮件并核验 receiveVerified=true。
- 已用下列命令写本轮检查点，包含邮件 job、实收、处置和待观察项。

```bash
bun /root/unidesk/scripts/cli.ts tasktree checkpoint write --task tt_44768d47-cd96-4ce8-a4bb-9fe626d1d2cd --status in_progress --progress 99 --summary '本轮摘要' --reasoning '- 本轮实际证据'
```

直接写常驻看板检查点，无需查询 owner、登记名单或接管。
替换摘要和证据为真实内容。采集后先写进度，再补查、发信，最后写交付检查点。
严格核对窗口和报告 ID，不得引用上个窗口的邮件与检查点作为本轮回执。
最终回复列出报告 ID、邮件 job 及实收状态和检查点 ID。事件走下述单独路径。

## 入口

在 NC01 执行。无事件、无续问的新触发一律启动全巡。首批直接启动下文 patrol，等待时读取看板和规格。
直接在 /root/unidesk 执行以下原样命令，写进度也沿用其中的 tt_ 编号。

```bash
bun scripts/cli.ts tasktree checkpoint list --task tt_44768d47-cd96-4ce8-a4bb-9fe626d1d2cd --limit 3
```

看板读取失败时，仍须立即执行全巡采集，随后补记。按需 get --checkpoint。
历史事件已结束不能替代本轮。不得因定位、元数据或辅助工具失败提前交卷。
直接复用平台注入的运行配置，不改模型，不搜索任务列表或回读任务全文。

在 /root/api2business 工作。执行权威为 docs/specs/operational-observability.md，
先读“自动巡检执行与交付”，按需读对应章节及 skills/api2business/SKILL.md 的专项入口。
只用正式 CLI/API，先摘要后按异常下钻。相互独立的读取合并调用，留足等待时间。
只向模型返回有界事实和错误，不回显敏感信息，不另存审查材料。
关键证据、交付及续接游标写 TaskTree。禁止查自身或其他任务的 token 和模型费用。

## 选择一条路径

- 新定时或手动全巡执行下节。上轮未完事项单独续接，不能挤掉新窗口。
- 新鲜度、额度等事件核对 payload、事件 ID 与当前事实，仅处理对应范围。
  已有相同终态直接结束。误报按统一协议交接给“Code Session 改进与长效修复”。
- automatic-tasks.message 按 /root/unidesk/docs/reference/email-event-routing.md
  核对持久原文、决策版本、选项和授权对象。只处理相关事项。
- 续问、中断和重试以原窗口及检查点为准，只补缺失步骤。
  已交付且无新事实直接回复，不重复采集、发信、写相同检查点或启动全巡。

## 全巡

1. 记录本轮北京时间及固定窗口。在 /root/api2business 原样执行一次
   ```bash
   bun skills/api2business/scripts/api2business-cli.ts observability patrol --scope codex,ultrafast,claude,grok,deepseek --start "$(date -u -d '2 hours ago' +%FT%TZ)" --end "$(date -u +%FT%TZ)" --over-api https://api2business.hwpod.com --json
   ```
   长命令等待原调用返回，禁止重复启动。按实际返回窗口登记。
   后续产品命令沿用此前缀和绝对 URL。立即记录报告 ID。
   发信前先运行 observability followup --id 报告ID --scope codex,ultrafast,claude,grok,deepseek
   补核评分、覆盖、模板、充值、额度缓存及今日扣量。邮件标题和正文照用返回的北京起止时间。
   不重复查已有结果。仅缺明细时用 observability get --id 报告ID 配合 jq 选字段。
   不直接输出完整明细，按需用 jq 投影。主报告已有停滞、成本和余额。探活成本缺失才单补 probe-costs。
2. 分开核对两个系统 SLO、覆盖和真实错误，按规格排除 Luna、语音、探活与内部请求。
   比较 Codex、UltraFast、Claude、Grok、DeepSeek 快照、池分、最近自动轮次与上轮时间。
   核查 scores rank --calls 100 --summary、priority history、探活覆盖 120 分钟和模板漂移，
   已有字段复用。低分、陈旧、无样本和自动调度失败按
   skills/api2business/references/upstream-scheduling.md 自愈、回读和五域复验。
   低成功率主动核查响应提交阶段、精确正文、模板匹配、切号及候选耗尽。
   确有漏配按授权精确修复、全范围同步并核验。禁止泛化 400 和逐账号手工分流。
3. 核查共享钱包新鲜度、冲突、滚动消耗、停滞、充值建议及七日探活成本。
   UltraFast 单列用量、成本、首字延迟与可用供应商。共享钱包合并需求后只给一次充值建议。
   数据不全也要继续处置。按规格逐钱包取可得数据估算，复用 followup 的备付与候选。
   缺余额或精确金额时在一般储备表列暂估或条件建议、依据和核实动作，禁止因此留空两表。
   结合可调度状态与近期需求区分当前缺口和历史峰值备付。停用或包月渠道先核对供给与套餐。
   按技能批量 upstreams usage 跟原 workflow 至终态，核对 OpenCode Go 和 CommandCode
   三窗口及替代证据。按调度权威用 UniDesk messages sources 后 search --platform qq
   核对两小时已授权私聊与群聊供给。今日用户用量按 docs/specs/user-usage.md，
   复用 followup 的排队汇总，排除管理员、监控、探活，不披露个人明细。
4. 按规格“巡检邮件呈现”检查真实正文，含今日用量、两张充值表、三窗口、探活成本及缺口。
   不等事故闭合才报告。用 /root/unidesk 的 unidesk-email 技能发送，沿原 job 验证实收。
   写检查点分列本轮交付、事故和下一步，未交付明确原因并继续补缺。
   已实收仍需完成可自主处置，不能将无自然流量写成恢复。

## 处置与授权

只有真实用户失败、超时或可感知不可用才进入事故。探活、管理请求和额度异常单独记录。
确认宕机立即按既有授权止血。可修复部署 Api2Business，按改动测试、复验正式入口。
Sub2API 仅用现有运维入口及运行配置，不改源码、镜像、测试、依赖或网关。
不动用户账务，不购买、充值、增外部凭据或改变主体授权，不因探活成本改频率、模型或路由。
路由算法、批量停用、产品语义等高副作用变更须按
/root/unidesk/.agents/skills/unidesk-email/references/acceptance-mail.md 单独发【裁决】，
附任务、请求、版本及选项上下文。无回复不算批准。其他可自主工作继续。

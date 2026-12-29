# Web 全站复测与截图

适用于全站改版、切换卡顿、首屏慢、手机排版和复验中断。
从仓库根执行，示例入口必须与本机正式配置匹配。
指标按[首屏计时](../../../docs/specs/operational-observability.md#网页首屏性能)解释。
覆盖范围与证据边界见[全站首屏复测](../../../docs/specs/operational-observability.md#全站首屏复测)。

## 最短路径

先审查路由、构建产物、首次数据请求、缓存和渲染的共用代码。
用同一轮数据定位瓶颈，合并处理共享原因，再复测受影响范围。
全站需求按正式配置一次跑完，各标签不要逐个拼命令。

```bash
bun skills/api2business/scripts/api2business-cli.ts web review \
  --over-api https://api2business.hwpod.com
```

- 默认覆盖业务页、首页、登录页和性能面板。
  业务页复用本批独立会话，登录页直接打开。
  同源采集串行执行，进度在标准错误流显示。
- 结果表末尾给出索引。批量处理加 `--json`。
  索引与截图保存在本机独立目录。指定 `--output` 时传尚未创建的绝对目录。
- 定向回归按下表追加选项。未指定初始尺寸时分别导航桌面与手机，
  并在桌面导航后补拍配置的其他宽度。

| 目标 | 参数 |
|---|---|
| 首页和用量的手机首屏各三次 | `--profile home,ranking --screen mobile --rounds 3` |
| 两种上游调度作用域 | `--scope codex,grok` |
| 直接打开 30 天用量图 | `--days 30` |
| 性能面板 | `--profile web-performance` |

`--scope` 仅用于调度页或首页。UF 归属 Codex。
`--days` 只接受 7、30，等目标曲线后自动截全页。
`--rounds` 为每个组合的独立导航次数，范围 1 到 30。

## 结果与续采

1. 查看 `review.json` 的 `totals`。核对计划、完成、待采、失败、恢复及页面异常。
   采集失败和遥测读取失败都会返回非零。已采到的页面仍可能有业务异常。
2. 每项 `entries[].attempts` 保留每次尝试。先看 `process` 的退出码、信号、耗时、
   预算、超时与截断，再看 `diagnostics`、`measurement.warnings` 和错误阶段。
   无数据或读取不完整时保留未知，不能按零算。
3. 下载与接口读取、数字写入与完整首屏分别看。
   `windows[].report` 是同时段遥测。由[分段排查](observability.md#首屏测量)
   核对版本、初始尺寸和实绘样本。登录页未提交登录时不要求收到遥测。
4. 实际核图使用成功尝试的 `retainedScreenshots`。原始探针的临时路径会过期或复用。
  文件名注明初始视口或补拍尺寸，第二轮起加轮次，元素截图加 `element`。
  对照初始视口和裁切实际尺寸，避免将窄元素认成手机截图。
  状态未稳定、主体空白、错误遮挡或未呈现目标数据的截图不能交付。

有失败时可直接执行命令打印的续采参数。把下例路径替换为原索引所在目录。

```bash
bun skills/api2business/scripts/api2business-cli.ts web review \
  --resume --output /absolute/review-directory \
  --over-api https://api2business.hwpod.com
```

- 沿用原计划，不重复传筛选参数。主进程退出后浏览器可能已完成采集。
  续采先核对原入口、初始尺寸、结束状态、时间及报告与截图摘要。
  `recoveredFrom=manifest` 表示直接恢复浏览器已完成的记录，没有再导航。
  此时进程耗时来自浏览器回执，原命令输出截断状态未知。
  未完成、核验失败或截图损坏的项目才重新采集。
  仅遥测失败时只补原时间窗。首次失败和重试分别保留。
  登录失败先查凭据来源和入口，禁止对每页重复登录。
- 页面计划或目标入口变更时，保留原结果另开一轮。新版本比较用新目录。
  不靠手工修改进度文件制造通过。

## 单页与交互

连拍、裁切、点击和短时效会话用 `web screenshot`。
逐帧观察与独立导航分别计数。只需目标页面时不用再跑全站。
示例复验短时效会话，正常截图去掉时效选项。

```bash
bun skills/api2business/scripts/api2business-cli.ts web screenshot \
  --profile upstream-scheduling-v2 --scope codex --screen mobile \
  --session-ttl-seconds 20 --burst-count 10 --burst-interval 5s \
  --manifest /absolute/path/session-expiry.json \
  --over-api https://api2business.hwpod.com --json
```

- 单帧省略 `--screen` 采集所有布局。连拍默认桌面，手机需显式指定。
  `--burst-count` 为 1 到 30 帧，`--burst-interval` 为 200ms 到 10s。
  原始事件按需指定 `--manifest` 绝对文件路径，父目录自动创建。
- 业务页通过正式登录接口取得会话，凭据只在内存传给 WebProbe。
  短会话使用正式认证和配置的签名来源，时效须短于部署值。
  失效前后配对核验见[登录复验](../../../docs/reference/web-authentication.md)。
- `--click-selector` 在等待前点击已有控件。调度表头要等绑定后点击，
  如 `'#v2-account-table [data-sort-key="balance"][data-sort-bound="1"]'`。
  看图核对排序或翻页已生效。
  分层展开时可重复传入，按参数顺序等待和点击展示控件。
  如 `--click-selector '#reconcile-open' --click-selector '#reconcile-results tbody tr:first-child [data-wallet-index]'`
  依次打开对账面板和首个匹配的钱包。
  选择 `[data-reconcile-filter="adjusted"]` 查看有核查调整的钱包。
  核对原差额、充值段、计价、单次额外用量和剩余差额。
  用 `history` 和 `repeated` 分别验证历史倍率及相同统计只算一次。
- `--full-page` 展开页面，内部滚动容器仍按实际窗口显示。
  `--selector` 在稳定后裁切元素。
  调度表格取景见[上游与调度](upstream-scheduling.md#失败或误判模式)。
  冻结报告参数见[巡检验收](observability.md#验收)。

## 配置维护

新增、改名、退役或变更就绪标记时，维护 `config/api2business.example.yaml`
内的 `webProbe.smokeProfiles`。就绪条件要能证明主体已填入真实内容。
在部署仓库用 `config web-profiles` 预览差异。
确认后加 `--confirm`，再预览应无变化。已迁入用量页的独立毛利页只清理原内置配置，
保留自定义路径、视口和登录配置。日常复测无需重复同步配置。

## 收尾自查

- [ ] 页面清单来自正式配置并对过实际路由。首页、页内面板、登录和非导航入口没有遗漏。
- [ ] 先看目标内容，核对首屏有数据、可交互。空白时查认证、脚本、接口与祖先裁剪，
      连拍等稳定帧。仅有 HTTP 成功或加载框不能交付。
- [ ] 比较固定版本、页面、初始视口、缓存条件和样本数。区分首次打开、切换和自动刷新。
      不能用缩放后的手机截图推断手机首屏，不能用验收探测推断真实用户分位。
- [ ] 按遥测最慢阶段继续优化并同条件复测。写清有效样本、残留慢项、未覆盖范围和失败恢复。
      单个样本仅报本次值。时间有限时优先首屏和用户复现路径，按约定时间收尾。
- [ ] 桌面与手机检查长金额、固定列、窄屏横移、键盘焦点和控件触达。
      用量趋势按[用量验收](../../../docs/specs/user-usage.md#验收)检查选日、跨日、7 天与 30 天。
- [ ] 逐张核对交付图，按运行面规定发送合格截图并核实收件。
      CLI 不代发邮件，不改业务状态。证据充分后停止重复导航。

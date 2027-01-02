import { webReviewHelp, webScreenshotHelp } from "./web-help";

const entry = "bun skills/api2business/scripts/api2business-cli.ts";

const configOption = "可选；Api2Business 仓库根自动读取 config/api2business.yaml，其他 cwd 必须显式传入 owning YAML；查看帮助不加载配置";
const overApiOption = "实际查询或写入必填；owning YAML 声明的绝对 HTTP(S) URL，不接受别名、布尔开关或隐式目标";
const scopeOption = "可选；限定 owning YAML 中已配置的 scope，包括自定义 scope；生产排查应显式传入，避免把默认作用域当成所问作用域";
const jsonOption = "输出结构化回执，便于 jq 只投影必要字段";
const secretStdinOption = "只从 stdin 读取一行非空值；预览不读取，--confirm 才消费；进入 TTY 后按 Enter，管道需换行或 EOF；不接受 argv";

export function priorityHistoryHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "priority history",
    usage: `${entry} --config <owning-YAML> priority history --over-api <absolute-http(s)-URL> [--scope <configured-scope>] [--account <positive-id>] [--json]`,
    options: {
      "--config": "实际查询使用的 owning YAML；查看帮助不加载配置",
      "--over-api": "实际查询必填；owning YAML 声明的绝对 HTTP(S) URL，不接受别名或布尔开关",
      "--scope": "可选；只保留 profile、profiles 或自动执行归因含该作用域的轮次；取值来自 owning YAML 的已配置 scope",
      "--account": "可选；正整数账号 ID。给出后只返回该账号的前后优先级，不返回其他账号或原始 priorities",
      "--json": "展开匹配轮次的完整回执，包括作用域、触发方式、终态及实际变更数",
    },
    behavior: "只读查询原优先级执行历史，不触发评分、优先级调整或上游写入。未给 --account 时人类输出只打印有界轮次摘要，并披露过滤与展示省略数。",
    verification: "applied 只表示该轮执行过。单账号变化以 --account 的 before_priority 与 desired_priority 为准，再独立回读原生账号。",
  };
}

export function workflowStatusHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "workflow status",
    usage: `${entry} --config <owning-YAML> workflow status --id <workflow-id> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--id": "必填；异步作业回执返回的完整 workflowId",
      "--over-api": overApiOption,
      "--json": "展开完整 workflow 终态与 result；人类输出默认给出有界摘要",
    },
    behavior: "只读按 workflow ID 查询时序作业；submitted 或 running 不是成功，只有 terminal=true 才是终态。",
    verification: "核对 state、terminal、result.ok、操作专属计数与真实持久化回读；空闲探活轮次再回读 accounts idle-probe history。",
  };
}

export function nativeHelp(action?: string): Record<string, unknown> {
  const actions = ["start", "stop", "status", "logs"];
  const selected = !action || action.startsWith("-") ? null : action;
  if (selected && !actions.includes(selected)) throw new Error(`unknown native action ${selected}`);
  return {
    ok: true,
    command: `native${selected ? ` ${selected}` : ""}`,
    usage: `${entry} [--config <owning-YAML>] native ${selected ?? "start|stop|status|logs"} [--component all|api|worker|web]${!selected || selected === "start" ? " [--no-build]" : ""}${!selected || selected === "logs" ? " [--tail N]" : ""} [--json]`,
    options: {
      "--config": "仓库根自动读取 config/api2business.yaml，其他目录显式传 owning YAML。",
      ...(!selected || selected === "start" ? { "--no-build": "Compose 仅使用已构建镜像，仍需检查实际运行版本。" } : {}),
      "--component": "all、api、worker 或 web；省略时为 all",
      ...(!selected || selected === "logs" ? { "--tail": "日志尾部行数；省略时为 40" } : {}),
      "--json": "输出结构化回执",
    },
    behavior: "仅作用于 YAML 选中的实例。Compose 聚合启动后回读同项目状态。状态缺失、未运行或健康检查未通过时返回非零。无健康检查的组件显示 health=null，需经正式入口核验。",
  };
}

export function historicalBalanceHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams usage-cache restore",
    usage: `${entry} --config <owning-YAML> upstreams usage-cache restore --id <account-id> --base-url <https-url> --remaining-usd <USD> --since <original-observed-ISO-time> --confirm --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": "必填；目标运行面的 owning YAML",
      "--id": "必填；已核实余额对应的账号 ID",
      "--base-url": "必填；该钱包的 HTTPS 地址",
      "--remaining-usd": "必填；已核实的有限美元余额，允许负数和真实零",
      "--since": "必填；不晚于当前的原始观测时间，不能使用回填操作时间冒充新鲜余额",
      "--confirm": "必填；确认恢复已核实的历史成功值",
      "--over-api": "必填；owning YAML 声明的绝对 HTTP(S) URL，不接受别名或布尔开关",
      "--json": "输出结构化回执",
    },
    behavior: "仅恢复历史成功缓存，不探测供应商、不充值、不改写实际钱包余额；查看帮助不加载配置或执行写入。",
  };
}

export function upstreamsUsageHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams usage",
    usage: `${entry} --config <owning-YAML> upstreams usage [--accounts <id-or-range,...>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--accounts": "可选；正整数账号 ID、逗号列表或范围。省略时批量探测运行面既有账号，按供应商返回五小时/周/月额度",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "提交异步上游额度探测作业，回执 state=submitted 不是终态；再执行 upstreams status --id <workflow-id> 读取终态。额度低或探测失败只作巡检与调度证据，不触发暂停或事故。",
    verification: "用同一绝对 --over-api 追原 workflow，核对 succeeded/failed、quotaWindowCoverage、quotaProviderCoverage 与 lowQuotaWarnings；缺失窗口写 unknown，不填零。",
  };
}

export function upstreamBenchmarkHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams benchmark",
    usage: `${entry} --config <owning-YAML> upstreams benchmark [--id <account-id> --model <model>] [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--id": "可选；正整数 Sub2API 账号 ID。省略时只读取可用评测配置；给出后针对该账号评测",
      "--model": "可选；评测模型，省略时读取 owning YAML 的 operations.upstreamBenchmark.model",
      "--confirm": "执行确认；省略时只返回评测计划并设置 mutation=false",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "默认只读取评测配置或返回单账号评测预览；--confirm 提交异步评测，不修改账号状态、调度、分组或凭据。评测依赖该账号已就绪的专用探活 API Key。",
    verification: "用 workflow status --id <workflow-id> 追到终态，再以同一 URL 执行 upstreams benchmark-status --id <benchmark-run-id>；workflow 成功不等于评测通过，必须核对 run.state 与逐项 probes。",
  };
}

export function upstreamBenchmarkStatusHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams benchmark-status",
    usage: `${entry} --config <owning-YAML> upstreams benchmark-status --id <benchmark-run-id> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--id": "必填；评测运行 UUID，不是 Sub2API 账号 ID",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读读取一次评测运行的终态、事件和逐项探测结果；不重试、不修改账号或调度。",
    verification: "核对 run.state、error、probes 与完成时间；failed 且 probes 为空时先区分专用探活 Key 未就绪和上游请求失败。",
  };
}

export function upstreamBenchmarkHistoryHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams benchmark-history",
    usage: `${entry} --config <owning-YAML> upstreams benchmark-history --id <account-id> [--limit <N>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--id": "必填；正整数 Sub2API 账号 ID",
      "--limit": "可选；正整数返回条数，省略时为 20",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读读取账号的历史评测记录，不触发评测、不恢复账号或修改调度。",
    verification: "核对返回条数、运行状态、模型与探测结果；历史失败不能证明当前上游仍失败，需用本轮评测或真实流量复验。",
  };
}

export function accountInspectHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "accounts inspect",
    usage: `${entry} --config <owning-YAML> accounts inspect --accounts <id-or-range,...> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--accounts": "必填；正整数账号 ID、逗号列表或闭区间范围",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读查询账号状态、平台、调度可用性、优先级、容量和分组摘要，不返回 API Key 或 Secret，不修改账号。",
    verification: "核对 found、missingIds 与逐账号稳定 ID；摘要不能替代 credentials 或模板的原生回读。",
  };
}

export function readsQueryHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "reads query",
    usage: `${entry} --config <owning-YAML> reads query --file <broker-read-request.json> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--file": "必填；包含 key、kind、sql、parameters，可选 priority、cacheMode 与 setupStatements 的 JSON 请求文件",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "通过 Sub2API 单连接 broker 执行一条有界只读查询，不直连数据库、不写业务表；不得包含 Secret 或大范围全表扫描。",
    verification: "核对 rows、queueDurationMs、queryDurationMs 与查询窗口；行摘要不能替代需要完整正文的结论。",
  };
}

export function readsRuntimeHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "reads runtime",
    usage: `${entry} --config <owning-YAML> reads runtime --group <positive-id> --platform openai|anthropic|grok|deepseek|opencode_go|command_code|gemini --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--group": "必填；正整数 Sub2API 业务分组 ID",
      "--platform": "必填；分组对应的原生平台标识",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读实时读取所选分组的原生账号可用性、并发队列和 Sub2API 版本，不提供历史排队或单次选路结论。",
    verification: "核对 groupId、platform、availability、concurrency 与 nativeVersion；版本查询失败单独保留 unknown，不丢弃已取得的容量证据。",
  };
}

export function upstreamsUsageCacheHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams usage-cache",
    usage: `${entry} --config <owning-YAML> upstreams usage-cache [--accounts <id-or-range,...>] [--summary] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--accounts": "可选；正整数账号 ID、逗号列表或范围；省略时读取全部既有额度缓存行",
      "--summary": "可选；与 --json 合用时返回最多 100 个账号的有界缓存摘要，展开 OpenCode Go 与 CommandCode 三窗口覆盖；不改变完整默认输出",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读读取最近一次持久化额度缓存，不探测供应商、不充值、不恢复账号或修改调度。",
    verification: "核对 cachedAt、lastSuccessfulAt、账号覆盖及 attempt 结果；缺失窗口保持 unknown，不把缓存值当作本轮供应商探活成功。",
  };
}

export function rechargeCandidatesHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams recharge-candidates",
    usage: `${entry} --config <owning-YAML> upstreams recharge-candidates --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读生成充值候选与建议，不充值、不恢复账号、不修改余额或调度；证据不足的候选保留原因并降低置信度。",
    verification: "核对 candidateCount、耗尽与低余额分类、recommendedCount，并按 walletKey 去重；只有证据充分的候选才进入建议表。",
  };
}

type UpstreamWriteAction = "group-sync" | "recover" | "status" | "update" | "models sync";

export function upstreamWriteHelp(action: UpstreamWriteAction): Record<string, unknown> {
  const common = {
    ok: true,
    command: `upstreams ${action}`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
  };
  if (action === "recover") return {
    ...common,
    usage: `${entry} --config <owning-YAML> upstreams recover --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common.options,
      "--accounts": "必填；正整数账号 ID，可用逗号列表或闭区间范围；执行前去重并排序",
      "--confirm": "写入确认；省略时只返回账号 IDs 和 mutation=false",
    },
    behavior: "默认只读预览，返回 mutation=false。--confirm 仅恢复尚未启用的 API-key 账号。Codex 糖果题动态账号恢复时同时设为尾档，已启用账号保留原排名。",
    verification: "先用 upstreams status --id <workflow-id> 和同一绝对 URL 追到终态，再原生回读每个账号的 status、schedulable、额度与上游可用性；recovered 计数不证明上游已恢复供给。",
  };
  if (action === "status") return {
    ...common,
    usage: `${entry} --config <owning-YAML> upstreams status --id <workflow-id> [--summary] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common.options,
      "--id": "必填；异步 upstream 作业返回的 workflow ID",
      "--summary": "可选；输出有界终态摘要，保留额度窗口覆盖、低额度告警和失败原因分组；完整结果使用不带 --summary 的 --json",
    },
    behavior: "只读查询原 workflow，不提交新作业、不恢复账号、不修改调度；省略 --json 或追加 --summary 时显示有界终态摘要。",
    verification: "失败或部分完成返回非零，核对 state、terminal、result.ok、result.status 和各类计数；还在运行时继续查询同一 workflow，不用重新提交或账号成功状态替代。",
  };
  if (action === "group-sync") return {
    ...common,
    usage: `${entry} upstreams group-sync --source-group <ID-or-name> --target-group <ID-or-name> --mode add|remove [--platform <platform>] [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: { ...common.options,
      "--source-group":"源业务组，按实时成员取全集，包含已暂停或异常账号",
      "--target-group":"要补加或移出的业务组。两组支持 ID、全名或唯一名称片段，排除私有探活组",
      "--mode":"add 补齐差集，remove 只移除交集。始终保留源组和其他绑定",
      "--platform":"可选，限定两组所在平台",
      "--confirm":"默认只预览，确认后自动等待作业并回读。--json 展开全部账号变更和作业 ID",
    },
    behavior:"仅修改本次 API-key 账号的目标分组，沿用单账号更新的切号模板及首次入池优先级规则，不恢复账号。非适用账号单独报错。",
    verification:"核对 changeCount 和 overlapBefore。执行后检查 ok、overlapAfter、remaining 和 failures。结果未知先查原 workflowId，再用同一命令预览剩余差集。",
  };
  if (action === "update") return {
    ...common,
    usage: `${entry} --config <owning-YAML> upstreams update --id <account-id> [--base-url <https-url>] [--groups <id,id,...>] [--suffix <name>] [--rate <CNY/API_USD>] [--template-only] [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common.options,
      "--id": "必填；正整数 Sub2API API-key 上游账号 ID",
      "--base-url": "可选；HTTPS 供应商 origin。Anthropic 不写 /v1，只合并 credentials.base_url",
      "--groups": "可选；分组 ID 整表替换，并同步重写该平台切号模板；探活私有分组不得遗漏",
      "--suffix": "可选；与费率共同生成账号名，不单独重置 API key 或模型映射",
      "--rate": "可选；CNY/API_USD 费率；与 suffix 共同生成账号名",
      "--template-only": "可选；仅按当前平台和地址重新应用切号模板，不替换其他凭据",
      "--confirm": "写入确认；省略时只返回 mutation=false 的计划",
    },
    behavior: "默认只读预览；--confirm 提交异步单账号更新。只合并指定字段并重写切号模板，不充值、不恢复、不删除账号，也不替换 API key 或模型映射。",
    verification: "先用 upstreams status --id <workflow-id> 和同一绝对 URL 追到终态，再原生回读账号名、credentials.base_url、group_ids、切号模板及未改凭据；页面请求成功不等于持久化正确。",
  };
  return {
    ...common,
    usage: `${entry} --config <owning-YAML> upstreams models sync --accounts <id-or-range,...> --confirm --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common.options,
      "--accounts": "必填；正整数账号 ID，可用逗号列表或闭区间范围；批量按 ID 顺序处理",
      "--confirm": "写入确认；省略时只返回 mutation=false 的账号列表",
    },
    behavior: "默认只读预览；--confirm 直接执行原生模型发现和 mapping bulk merge。保留非映射凭据，不写 model_mapping 以外的账号字段；多账号遇到单账号失败会继续其余账号并以 failures 返回部分成功。",
    verification: "逐账号核对 result 中 persisted=true、persistedModelCount、changedModelCount、mappingAfter，并确认 failures 为空、非映射凭据未变；该命令是同步执行，不生成 workflow，不能改用 upstreams status 等待。",
  };
}

export function quotaMonitorSampleHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams quota-monitor sample",
    usage: `${entry} --config <owning-YAML> upstreams quota-monitor sample [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--confirm": "必填；提交一次手动额度采样作业。省略时只返回预览并设置 mutation=false",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "提交页面同源的 upstream.quota.sample 作业，等待同一 workflow 终态，再读取同一 quota-summary 缓存；不会修改采样间隔、余额或调度配置。",
    verification: "只有 workflow state=completed 且 sampledAt 相对提交前前进才返回 ok=true；同时核对 stages、knownWallets、unknownWallets 与 cacheAdvanced。",
  };
}

const idleProbeActions = ["review", "plan", "history", "verify", "coverage", "reconcile", "run"] as const;

export function idleProbeHelp(action?: string): Record<string, unknown> {
  const selected = action && idleProbeActions.includes(action as typeof idleProbeActions[number]) ? action : null;
  if (action && !selected && action !== "--help") throw new Error(`unknown accounts idle-probe action ${action}`);
  if (selected === "review") return {
    ok: true, command: "accounts idle-probe review",
    usage: `${entry} accounts idle-probe review --scope <scope> [--window-minutes N | --since ISO [--until ISO]] [--summary] [--compare] --over-api <absolute-http(s)-URL> [--json]`,
    behavior: "自动轮次按开始时间取最近 1 至 1440 分钟，默认 30 分钟。也可指定带时区的起止时间，含起不含止。覆盖和计划为当前读取。--summary 跳过评分快照和逐账号输出，保留 wallet、failureStages、fingerprint、penalties 和最近三项问题。--compare 同时返回本窗与前一等长窗口的探活账单、请求归因和免复测估算。",
    verification: "coverage 为网关归属，missing 为自动题缺口。Codex 查看 promotion 和账号实际通过次数。历史超时保留部分证据并报告 historyError，计划读取失败报告 planError，均退出非零。",
  };
  if (selected === 'verify') return { ok: true, command: 'accounts idle-probe verify',
    usage: `${entry} --config <owning-YAML> accounts idle-probe verify --scope <scope,...> --since <ISO-with-timezone> --over-api <absolute-http(s)-URL> [--json]`,
    behavior: '按作用域只读核对切换后最新自动轮次。不发探针、不调整优先级。', verification: '以终态、实际题型和 HTTP 证据判定生效；账号答错仍显示失败原因。任一作用域证据不足退出非零。' };
  const usageSuffix = selected === "history"
    ? "[--scope <configured-scope>] [--page N]"
    : selected === "coverage"
      ? "[--scope <configured-scope>] [--window-minutes N]"
      : selected === "reconcile"
        ? "[--accounts <id-or-range,...>] [--scope <configured-scope>] [--confirm]"
        : selected === "run"
          ? "[--accounts <id-or-range,...>] [--scope <configured-scope>] [--rounds 1..10] [--confirm]"
          : selected === "plan"
            ? "[--accounts <id-or-range,...>] [--scope <configured-scope>]"
            : `${idleProbeActions.join('|')} [options]`;
  const options: Record<string, string> = {
    "--config": configOption,
    "--over-api": overApiOption,
    "--scope": scopeOption,
    "--json": jsonOption,
  };
  if (selected === "plan" || selected === "reconcile" || selected === "run" || selected === null) {
    options["--accounts"] = "可选；正整数账号 ID、逗号列表或范围；省略表示该作用域全部候选账号";
  }
  if (selected === "history" || selected === null) options["--page"] = "可选；正整数页码，省略为 1";
  if (selected === "coverage" || selected === null) options["--window-minutes"] = "可选；窗口为 1 到 1440 分钟，coverage 默认 20 分钟，review 默认 30 分钟；生产核对同时查看 24 小时窗口";
  if (selected === "run" || selected === null) options["--rounds"] = "可选；1 到 10 的整数，省略为 1";
  if (selected === "reconcile" || selected === "run" || selected === null) options["--confirm"] = "写入确认；省略时只返回预览并设置 mutation=false";
  const usageAction = selected ?? idleProbeActions.join('|');
  const usageTail = selected ? usageSuffix : "[options]";
  return {
    ok: true,
    command: `accounts idle-probe${selected ? ` ${selected}` : ""}`,
    usage: `${entry} --config <owning-YAML> accounts idle-probe ${usageAction} ${usageTail} --over-api <absolute-http(s)-URL> [--json]`,
    options,
    behavior: selected === "plan"
      ? "只读计算同作用域待探活计划，不创建隔离 Key、不发送探活请求。"
      : selected === "history"
        ? "只读读取持久化轮次，按 --page N 翻页。核对热门账号降权和恢复用 upstream-scheduling-v2 review --scope codex --since ISO --summary。"
        : selected === "coverage"
          ? "只读统计同作用域专用 Key 的覆盖记录；短窗口缺失不等于账号永久无样本。"
          : selected === "reconcile"
            ? "默认只读预览；--confirm 仅补齐缺失的探活隔离绑定，不发送探活请求、不改账号状态。"
            : selected === "run"
              ? "默认只读预览；--confirm 提交异步探活轮次，只执行 active、schedulable、已就绪且非 in-flight 的账号。"
              : "plan、history、coverage 只读；reconcile 和 run 默认预览，只有 --confirm 才写入。",
    verification: selected === "reconcile"
      ? "先核对预览中的缺失绑定，再确认执行；回读同作用域 coverage、账号隔离分组和 workflow 终态。"
      : selected === "run"
        ? "用 workflow status --id <workflow-id> 追踪真实终态，再回读 idle-probe history 与 coverage；作业创建成功不等于探活完成。"
        : "以同作用域 workspace 的 plan、history、coverage 和真实账号范围交叉核对，不用其他作用域或旧全局标签推断。",
  };
}

const schedulingActions = ["scopes", "snapshot", "review", "verify", "plan", "priority-run", "model-sync"] as const;

export function upstreamSchedulingV2Help(action?: string, subaction?: string): Record<string, unknown> {
  const selected = action && schedulingActions.includes(action as typeof schedulingActions[number]) ? action : null;
  if (action && !selected && action !== "--help") throw new Error(`unknown upstream-scheduling-v2 action ${action}`);
  const modelSyncAction = selected === "model-sync" && subaction && ["plan", "run", "history"].includes(subaction)
    ? subaction
    : null;
  const path = selected === "model-sync"
    ? `model-sync ${modelSyncAction ?? "plan|run|history"}`
    : selected ?? "scopes|snapshot|review|verify|plan|priority-run|model-sync";
  const options: Record<string, string> = {
    "--config": configOption,
    "--over-api": overApiOption,
    "--scope": scopeOption,
    "--json": jsonOption,
  };
  if (selected === "review" || selected === "verify") {
    if (selected === "review") options["--summary"] = "省略 promotion.accounts，保留全池核验、写回轮次及启用热门检测时的 hotProbes。";
    if (selected === "review") options["--accounts"] = "仅筛选批次明细，支持账号 ID 逗号列表或范围，仍核验全池";
    options["--scope"] = "逗号分隔，默认所有已启用自动优先级的作用域";
    options["--since"] = "必填，带时区的 ISO 发布时间";
    options["--rounds"] = "每域最近自动优先级轮数，默认 2，范围 1–25。review 同时最多展示这么多轮已加载的 Codex 自动探活。";
  }
  if (selected === "snapshot") {
    options["--refresh"] = "同步等待一次读模型重建；不得与 --cache-only 同时使用";
    options["--cache-only"] = "只读取最近成功缓存，不触发刷新；用于刷新失败后的单次兜底";
    options["--summary"] = "输出有界巡检摘要；保留状态、池分、账号计数、覆盖及最近历史，完整数据继续使用不带 --summary 的 --json";
  }
  if (selected === "priority-run") options["--confirm"] = "执行确认；省略时只返回预览并设置 mutation=false";
  if (selected === "model-sync") {
    options["--accounts"] = "可选；正整数账号 ID、逗号列表或范围，省略表示该作用域全部候选账号";
    if (!modelSyncAction || modelSyncAction === "run") options["--confirm"] = "执行确认；省略时只返回预览并设置 mutation=false";
    if (!modelSyncAction || modelSyncAction === "history") options["--page"] = "可选；正整数页码，省略为 1";
  }
  const usage = selected === "review"
    ? `${entry} upstream-scheduling-v2 review --since ISO [--summary] [--scope codex] [--rounds N] [--accounts ids] --over-api <absolute-http(s)-URL> [--json]`
    : selected === "verify"
    ? `${entry} upstream-scheduling-v2 verify --since ISO [--scope name,...] [--rounds N] --over-api <absolute-http(s)-URL> [--json]`
    : selected === "priority-run"
    ? `${entry} --config <owning-YAML> upstream-scheduling-v2 priority-run --scope <configured-scope> [--confirm] --over-api <absolute-http(s)-URL> [--json]`
    : selected === "snapshot"
      ? `${entry} --config <owning-YAML> upstream-scheduling-v2 snapshot [--scope <configured-scope>] [--refresh|--cache-only] [--summary] --over-api <absolute-http(s)-URL> [--json]`
      : selected === "model-sync"
        ? `${entry} --config <owning-YAML> upstream-scheduling-v2 model-sync ${modelSyncAction ?? "plan|run|history"} [--scope <configured-scope>] [--accounts <id-or-range,...>]${!modelSyncAction || modelSyncAction === "run" ? " [--confirm]" : ""}${!modelSyncAction || modelSyncAction === "history" ? " [--page N]" : ""} --over-api <absolute-http(s)-URL> [--json]`
        : `${entry} --config <owning-YAML> upstream-scheduling-v2 ${path} [--scope <configured-scope>] --over-api <absolute-http(s)-URL> [--json]`;
  return {
    ok: true,
    command: `upstream-scheduling-v2 ${path}`,
    usage,
    options,
    behavior: selected === "review" ? "一次只读复验自动轮次、Codex 提档计划、原生优先级与窗口流量。默认全部自动域，指定范围须含 codex。" : selected === "verify" ? "逐域只读刷新一次，按发布时刻筛选自动轮次，未通过时非零退出。" : selected === "snapshot"
      ? "默认读取缓存；缓存陈旧时最多等待约 10 秒让服务后台重建完成后返回最新回执，重建失败或超时则原样返回陈旧回执；--refresh 同步等待重建；--cache-only 只读最近成功缓存。三者均为只读，不修改调度配置。"
      : selected === "priority-run"
        ? "默认只读预览；--confirm 通过原生 worker 执行一次指定作用域的优先级调整，不直接连接业务库。"
        : selected === "model-sync"
          ? "plan 与 history 只读；run 默认预览，--confirm 后执行模型同步，并用 workflow 与原生账号回读核验。"
          : "scopes 与 plan 只读；其他动作按各自 usage 执行，不把页面存在或请求成功当作业务终态。",
    verification: selected === "review" ? "热门降权或糖果未达标账号越过尾档、缺账号或读取失败均非零。hotProbes 按操作 ID 对齐探活与计划，priority 为 null 表示没有匹配证据。pending 时保留起点重查。" : selected === "verify" ? "核对每域轮次及写回数。probeHealth 单独展示，调度执行成功不代表供给正常。" : selected === "snapshot"
      ? "同时核对 cache.state、cache.complete、capturedAt、cache.sections、failedSections 与 lastCompleteAt；state=stale 且 complete=true 不等于刷新失败。"
      : selected === "priority-run"
        ? "回读 priority history --scope <scope>、snapshot 和 plan，核对真实变更数、查询耗时、score_error 与阻断原因；applied 只表示执行过。"
        : "以同一绝对 URL 的 workflow 终态、同作用域 snapshot/plan 和原生账号回读交叉核验，不跨作用域推断。",
  };
}

export function scoreRankHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "scores rank",
    usage: `${entry} --config <owning-YAML> scores rank [--calls N] [--account <id-or-name>] [--group <id-or-exact-name>] [--summary] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--calls": "可选；必须是 owning YAML monitor.recentCallOptions 中的值（默认 100/500/1000/2000/5000），覆盖本窗口最近调用样本上限；省略时读取 monitor.recentCallLimit",
      "--account": "可选；只读取一个账号，接受正整数 ID 或精确账号名",
      "--group": "可选；只读取一个业务分组，接受正整数 ID 或精确分组名",
      "--summary": "可选；只返回刷新时间、查询耗时、等级与可用性计数及少量高低分账号；自动巡检优先使用，完整明细继续省略该参数",
      "--json": jsonOption,
    },
    behavior: "读取当前账号评分与真实刷新结果；不会把已有旧缓存当成本次查询成功。",
    verification: "核对 refreshedAt 是否前进、queryDurationMs、账号数，以及窗口失败率、突发失败率和有效失败率；单账号变化再用 priority history --account 回读。",
  };
}

export function modelAliasHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams model-alias",
    usage: `${entry} --config <owning-YAML> upstreams model-alias --id <account-id> --model <alias> --upstream-model <upstream-model> [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--id": "必填；正整数 Sub2API 账号 ID",
      "--model": "必填；对外暴露的模型别名，原样写入 model_mapping 键",
      "--upstream-model": "必填；该别名映射到的上游模型，写入 model_mapping 值",
      "--confirm": "执行确认；省略时只返回预览并设置 mutation=false",
      "--json": jsonOption,
    },
    behavior: "只合并单个账号的 model_mapping 键，不改其他键、优先级、分组、并发或凭据；默认预览，--confirm 后写入并回读 persisted。",
    verification: "回读 model_mapping 中该别名与目标上游模型，核对 persisted=true、mappingKeyCount 只增不减；回滚动作见回执 deleteModel。",
  };
}

export function upstreamCreateHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams create",
    usage: `${entry} --config <owning-YAML> upstreams create --platform <platform> --base-url <https-url> --suffix <name> --groups <id,id,...> --api-key-stdin [--pool-mode true|false] [--rate <temporary-CNY/API_USD>] [--priority N --capacity N --recharge-cny <CNY>] [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--platform": "必填；openai、grok、anthropic、deepseek 或 gemini",
      "--base-url": "必填；供应商 HTTPS origin，不静默回退到平台默认地址",
      "--suffix": "必填；用于生成账号名的供应商后缀",
      "--groups": "必填；实时解析出的业务分组 ID，逗号列表；不提供默认业务分组",
      "--pool-mode": "可选；true 或 false，按平台模板与 owning policy 校验",
      "--rate": "可选；创建后探测前的临时 CNY/API_USD 费率，不能替代最终费率回读",
      "--priority": "可选。新建 Codex 糖果题动态账号按配置从尾档开始，该参数不能覆盖。其他账号默认使用上游管理配置。",
      "--capacity": "可选。正整数账号并发，默认使用上游管理配置。",
      "--recharge-cny": "可选；创建后充值的人民币金额",
      "--api-key-stdin": secretStdinOption,
      "--confirm": "执行确认；省略时只返回脱敏计划且不读取 stdin",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    secretInput: {
      flag: "--api-key-stdin",
      format: "恰好一行非空 API key；管道多行会失败，不静默截断",
      pipe: `printf '%s\\n' "$API_KEY" | ${entry} --config <owning-YAML> upstreams create <required-options> --api-key-stdin --confirm --over-api <absolute-http(s)-URL>`,
      terminal: "按 Enter 提交；没有换行时用 Ctrl-D 结束输入",
      boundary: "密钥不得进入 argv、帮助输出、日志或回执",
    },
    behavior: "默认预览；--confirm 只读取一次 stdin 密钥并提交上游创建、费率探测、分组、模型发现与 model_mapping 同步、切号模板和探活初始化。",
    verification: "保留 workflow ID，使用 upstreams status --id <workflow-id> 追到终态；分别核对 modelSync.results[].persisted=true、配置回读、Secret presence 和实际探活结果。",
  };
}

export function upstreamInitializeHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams initialize",
    usage: `${entry} --config <owning-YAML> upstreams initialize --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--accounts": "必填；正整数账号 ID、逗号列表或闭区间范围；执行前去重并排序",
      "--confirm": "执行确认；省略时只返回账号 ID 和 mutation=false 计划",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "默认预览；--confirm 仅补齐既有账号的同平台切号模板、私有探活绑定和 Codex 强制 Responses，并执行一次手动探活；不重建账号、不读取供应商密钥，也不替代 upstreams models sync。",
    verification: "使用 upstreams status --id <workflow-id> --summary --json 和同一绝对 URL 追到终态，核对 targetCount、verifiedCount、probeVerifiedCount 与 status；partial 不代表全部完成。",
    retry: "重试复用原账号 ID，不重新创建账号、不并入默认业务分组，也不重复写入已对齐资源。",
  };
}

export function upstreamTemplateHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams template",
    usage: `${entry} --config <owning-YAML> upstreams template [--accounts <id-or-range,...>] [--check|--confirm] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--accounts": "可选；正整数账号 ID、逗号列表或范围，单次最多 100 个稳定 ID。单平台更新必须覆盖该平台全部未删除 API-key 账号；超过 100 个时按稳定 ID 顺序分批，每批分别预览、确认并核对终态",
      "--check": "只读核对；通过 broker 回读运行态规则并与 owning YAML 及转接 API-key 策略逐账号比较，不提交写入作业",
      "--confirm": "执行确认；省略时只返回目标账号、平台与 mutation=false 计划",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "默认预览；--check 只读比较完整运行态模板；--confirm 按账号所属平台应用切号模板，提交异步作业。未传 --accounts 时会覆盖全部已配置模板平台，不能用于单平台更新。",
    verification: "只读检查核对 targetCount、verifiedCount、misalignedCount 与 skippedCount；写入时再用 upstreams status --id <workflow-id> 和同一绝对 URL 核对 targetCount、appliedCount、verifiedCount、failedCount、misalignedCount；分批时各批并集必须等于该平台完整目标集合，再按平台无缓存回读规则和未改平台边界。",
  };
}

export function upstreamListHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams list",
    usage: `${entry} --config <owning-YAML> upstreams list [--page <positive-integer>] [--search <text>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--page": "可选；正整数页码，省略时为第 1 页",
      "--search": "可选；对上游账号列表进行有界搜索",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读查询上游账号分页列表，不创建账号、不修改调度、不读取或输出 API key。",
    verification: "核对分页元数据、搜索条件和账号 ID；列表摘要不能替代单账号 credentials、分组、模板和探活回读。",
  };
}

export function upstreamsGroupHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "upstreams",
    usage: `${entry} --config <owning-YAML> upstreams <operation> [options] --over-api <absolute-http(s)-URL> [--json]`,
    operationHelp: [
      "upstreams create --help",
      "upstreams initialize --help",
      "upstreams template --help",
      "upstreams list --help",
      "upstreams group-sync --help",
      "upstreams update --help",
      "upstreams recover --help",
      "upstreams status --help",
      "upstreams models sync --help",
      "upstreams model-alias --help",
      "upstreams usage --help",
      "upstreams usage-cache --help",
      "upstreams recharge-candidates --help",
      "upstreams quota-monitor sample --help",
    ],
    behavior: "操作级帮助是参数真相；查看帮助不加载配置、不读取 stdin、不连接运行面。未知操作帮助返回失败，不回退整份根命令表。",
  };
}

export function errorsAggregateHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors aggregate",
    usage: `${entry} --config <owning-YAML> errors aggregate [--start ISO --end ISO] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>] [--model <exact-id>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--start": "可选；与 --end 同时提供，按半开区间过滤错误样本",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
      "--limit": "可选；限制参与聚合的错误记录数",
      "--top": "可选；限制返回的高频签名数",
      "--account": "可选；按正整数账号 ID 或精确账号名过滤",
      "--group": "可选；按正整数分组 ID 或精确分组名过滤",
      "--model": "可选；按精确模型 ID 过滤",
      "--json": jsonOption,
    },
    behavior: "只读聚合窗口内错误签名、恢复与切号证据，不读取请求正文或修改账号。探活流量默认排除。",
    verification: "核对窗口、样本数、去重请求数、恢复数和签名分组；聚合结果不能替代单请求链核验。",
  };
}

export function errorsDiagnoseHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors diagnose",
    usage: `${entry} --config <owning-YAML> errors diagnose [--start ISO --end ISO] [--request-id <request-id>] [--model <exact-id>] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--start": "可选；与 --end 同时提供，按半开区间过滤错误样本",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
      "--request-id": "可选；精确读取一个网关请求的错误链",
      "--model": "可选；按精确模型 ID 定位错误链",
      "--limit": "可选；限制参与诊断的错误记录数",
      "--top": "可选；限制返回的展示链数，默认 50、上限 100",
      "--account": "可选；按正整数账号 ID 或精确账号名过滤",
      "--group": "可选；按正整数分组 ID 或精确分组名过滤",
      "--json": jsonOption,
    },
    behavior: "只读返回错误尝试、最终签名、恢复与切号证据，不读取或改写业务请求。探活流量默认排除。",
    verification: "单请求以 requestId 的完整链为准；窗口诊断的 topN 不是全窗链数，需结合 errors list 或逐请求 inspect。",
  };
}

export function errorsCooldownsHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors cooldowns",
    usage: `${entry} --config <owning-YAML> errors cooldowns [--since ISO] [--until ISO] [--limit N] [--account <id-or-name>] [--model <exact-id>] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--since": "可选；本次诊断窗口起点，使用带时区 ISO 时间",
      "--until": "可选；本次诊断窗口终点，使用带时区 ISO 时间且必须晚于 --since",
      "--limit": "可选；限制参与诊断的冷却事件数",
      "--account": "可选；按正整数账号 ID 或精确账号名过滤",
      "--model": "可选；按精确模型 ID 过滤",
      "--json": jsonOption,
    },
    behavior: "只读关联冷却事件、请求错误与后续切号证据，不修改账号或调度状态。",
    verification: "核对 summary、events 与 currentlyActiveEvents；suspect_client_or_routing_error 只是复核候选，不能直接证明误触发。",
  };
}

export function errorsListHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors list",
    usage: `${entry} --config <owning-YAML> errors list [--limit N] [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--over-api": overApiOption,
      "--limit": "可选；限制返回的错误记录数",
      "--start": "可选；与 --end 同时提供，按半开区间过滤错误记录",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
      "--json": jsonOption,
    },
    behavior: "只读列出错误记录并默认排除探活流量；不会把零命中解释为没有历史错误。",
    verification: "核对窗口、记录总数、响应中的 probeRowsExcluded 与逐请求身份；需要恢复或切号结论时继续 errors diagnose 或 inspect。",
  };
}

export function errorsInspectHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors inspect",
    usage: `${entry} --config <owning-YAML> errors inspect --request-id <request-id> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--request-id": "必填；Sub2API 网关请求 ID",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "并行只读请求详情与错误诊断链；返回尝试、上下游状态码、恢复、切号和正文证据摘要，不读取或修改完整业务请求。",
    verification: "核对 request.attempts、diagnosis.chains、finalSignature、recovered、failoverTriggered，以及 templateMatched 是否明确可证。",
  };
}

export function errorsCommitStageHelp(): Record<string, unknown> {
  return {
    ok: true,
    command: "errors commit-stage",
    usage: `${entry} --config <owning-YAML> errors commit-stage --request-id <request-id> --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      "--config": configOption,
      "--request-id": "必填；Sub2API 网关请求 ID",
      "--over-api": overApiOption,
      "--json": jsonOption,
    },
    behavior: "只读投影系统日志中的响应提交与切号抑制标记，不读取或输出完整日志正文。无日志时返回 complete=false 和 missingReason，不推断为未抑制。",
    verification: "核对 evidenceCount、complete、missingReason、上游或兜底响应是否已写出，以及 failoverSuppressedAfterSemanticOutput；缺失日志必须保留未知。",
  };
}

export function observabilityActionHelp(action: string): Record<string, unknown> {
  if (action === "web-performance") return {
    ok: true, command: "observability web-performance",
    usage: `${entry} observability web-performance [--start ISO --end ISO | --profile cpu] --over-api <absolute-http(s)-URL> [--summary] [--json]`,
    options: {
      "--config": configOption, "--over-api": overApiOption,
      "--start": "与 --end 成对使用，含时区，默认过去 24 小时。",
      "--end": "截止时刻不含在内，使用带时区的 ISO 时间。",
      "--profile": "仅 cpu，对当前 API 单次采样约 20 秒，不带时间窗或 --summary。",
      "--summary": "汇总浏览器实访、验收样本数，分页面、版本、初始尺寸列出首屏 P50、P95 和样本数。",
      "--json": "默认返回完整历史分组。加 --summary 仅返回主要指标和计数。",
    },
    behavior: "默认只读网页遥测，不生成巡检报告，也不采集页面。即时 CPU 采样单独执行。",
    verification: "先核对时间窗和来源。数字实绘只读 summaryPaintMs，首屏就绪读 firstViewMs。无样本时不做推断。",
  };
  const common = {
    "--config": configOption,
    "--over-api": overApiOption,
    "--json": jsonOption,
  };
  if (action === "patrol" || action === "followup") {
    const create=action==="patrol";
    const window=create?"--start ISO --end ISO":"--id UUID [--resume] [--workflow-id ID] [--only SOURCE[,SOURCE...]] [--summary]";
    return {
      ok:true,command:`observability ${action}`,
      usage:`${entry} observability ${action} --scope NAME[,NAME...] ${window} --over-api <absolute-http(s)-URL> [--json [--brief]]`,
      options:{...common,"--brief":"配合 --json 按 columns 与 rows 紧凑显示，不与 --summary 合用","--scope":"必填，逗号分隔的调度域",...(create?{
        "--start":"窗口起点，含时区","--end":"窗口排他终点，含时区",
      }:{
        "--id":"必填，原报告 ID","--resume":"回读原报告并补取当前快照、截至窗口末的七日探活成本",
        "--workflow-id":"仅读取原额度工作流一次，不提交、不等待",
        "--only":"按逗号补查 report、probeCosts、snapshot.域名、today、scores、templates、recharge、reserves、quota 或 coverage.域名，不能与 --resume、--workflow-id、--summary 合用",
        "--summary":"仅预览，充值候选、备付、额度各最多三条",
      })},
      behavior:create?"新建一次冻结报告，读取各域快照与七日探活成本。":"按 ID 读取冻结报告，results 为补查，observedAt 为补查开始时间。--resume 或 --only 指定时才补取快照与探活成本。",
      verification:"核对 report.id、report.window 和 errors。来源失败保留成功结果并非零退出。工作流 terminal 与账号成功数分开判断。",
    };
  }
  if (action === "report") return {
    ok: true,
    command: "observability report",
    usage: `${entry} --config <owning-YAML> observability report [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--include-records] [--json]`,
    options: {
      ...common,
      "--start": "可选；与 --end 同时提供，使用同一半开窗口；省略时读取最近两小时",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
      "--include-records": "可选；展开完整钱包与成本明细；省略时各保留前 10 条并披露总数",
    },
    behavior: "只读生成冻结的两系统 SLO 报告；不会刷新评分、探活、余额或调度。",
    verification: "核对 window、Sub2API 与 Api2Business 独立 SLO、sourceCoverage、businessLimitBreakdown 和 ttftBreakdown；缺失样本不能判达标。",
  };
  if (action === "consumption-stalls") return {
    ok: true,
    command: "observability consumption-stalls",
    usage: `${entry} --config <owning-YAML> observability consumption-stalls [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common,
      "--start": "可选；与 --end 同时提供；当前与上一窗口使用相同长度",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
    },
    behavior: "只读两窗消耗停滞读模型；强触发、watch 与 demand-insufficient 分别保留，不修改供给或调度。",
    verification: "核对 summary、alerts、逐账号 classification/reasonCodes、余额新鲜度、两窗真实成本和平台流量降幅。",
  };
  if (action === "upstream-margin") return {
    ok:true,command:"observability upstream-margin",
    usage:`${entry} observability upstream-margin --over-api <absolute-http(s)-URL> [--json]`,
    behavior:"只读最近一次滚动外客毛利、亏损告警、自动停调和冻结样本复算，不触发调度变更。",
    verification:"核对 status、window、sampledPolicy、summary、records 和 recovery。"
  };
  if (action === "funding") return {
    ok:true,command:"observability funding",
    usage:`${entry} observability funding --start ISO --end ISO --over-api <absolute-http(s)-URL> [--file <json>] [--affected-only|--include-records] [--json]`,
    options:{...common,"--start":"含起点，无时区时按榜单时区","--end":"不含终点",
      "--file":"仅含 wechatPricing 的候选 JSON，替代本机配置试算，不写入",
      "--affected-only":"只附估算、未计价和绑定不符的明细","--include-records":"附全部手工入账，不含微信原文和联系方式"},
    behavior:"通过只读 broker 核对微信手工入账。默认仅汇总，source 区分本机配置与候选文件。",
    verification:"核对 estimated、freeUnits、revenueCny。窗口内绑定冲突或缺价时保留汇总并非零退出。"
  };
  if (action === "margin") return {
    ok: true, command: "observability margin",
    usage: `${entry} observability margin [--days 7|30] [--check] --over-api <absolute-http(s)-URL> [--include-records] [--json]`,
    options: {...common, "--days":"趋势自然日数，默认 7，可选 30", "--check":"同一快照逐日核对销售、重置卡到账、探活和毛利率，默认仅返回核对结果", "--include-records":"附每日汇总、重置到账明细和按账号、模型、售卖倍率分组的销售毛利，不输出用户身份或卡号"},
    behavior: "刷新用量榜单快照和趋势，按面板口径核算销售毛利与自用成本，不修改计价配置或账本。",
    verification: "顶层按榜单日期，window 按所选自然日合计。resetCny 已从收入冲减。baseline 为基准价对照，reconciliation 显示核对差异。核对 detectedRecords、walletRateRecords 与 missingRecords，sameDayRecords 包含在缺价内。成本读取失败保留可用结果并非零退出。",
  };
  if (action === "costs") return {
    ok: true,
    command: "observability costs",
    usage: `${entry} --config <owning-YAML> observability costs [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--include-records] [--json]`,
    options: {
      ...common,
      "--start": "可选；与 --end 同时提供；省略时读取过去七天",
      "--end": "可选；不晚于当前时间，且必须晚于 --start",
      "--include-records": "可选；展开全部钱包与账号成本明细",
    },
    behavior: "只读逐日实际成本、共享钱包余额和记录覆盖；不使用余额差推算成本。",
    verification: "核对 walletSummary、cost.accountSummary、滚动 24 小时成本、余额来源时间和缺失原因；部分覆盖不能写成完整成本。",
  };
  if (action === "probe-costs") return {
    ok: true,
    command: "observability probe-costs",
    usage: `${entry} --config <owning-YAML> observability probe-costs [--days 1..90 [--end ISO] | --start ISO --end ISO [--scope NAME]] --over-api <absolute-http(s)-URL> [--json]`,
    options: {
      ...common,
      "--days": "自然日模式支持 1 到 90 天，默认 7 天，可单传 --end",
      "--start": "与 --end 同传时对比前一等长窗口，需带时区且最长 24 小时，不能与 --days 合用",
      "--scope": "固定窗口可选单个调度域，限制自动和手动归因，全平台合计仍包括其他域和 IQ Test",
      "--end": "可选；统计截止时间，不晚于当前时间",
    },
    behavior: "只读按配置时区统计探活请求、token、已知成本、覆盖率与账号/分组/平台/模型分布；不修改探活频率或路由。",
    verification: "自然日核对 summary、days、coverage 和最近完整日预算。固定窗口核对 previous、current、delta、unmatched 和 idleEstimate。估算不计入实付。",
  };
  if (action === "get") return {
    ok: true,
    command: "observability get",
    usage: `${entry} --config <owning-YAML> observability get --id <UUID> --over-api <absolute-http(s)-URL> [--include-records] [--json]`,
    options: { ...common, "--id": "必填；已冻结报告 UUID", "--include-records": "可选；展开完整钱包与成本明细" },
    behavior: "只读原冻结报告，不重新计算，也不套用当前目标或倍率。",
    verification: "核对报告 ID、原始窗口、目标、比较符、来源与覆盖；当前配置不能改写历史标签。",
  };
  if (action === "check") return {
    ok: true,
    command: "observability check",
    usage: `${entry} --config <owning-YAML> observability check [--rounds 1..10] --over-api <absolute-http(s)-URL> [--json]`,
    options: { ...common, "--rounds": "可选；1 到 10 轮，省略时为 3" },
    behavior: "只读逐轮采样 broker、额度和充值候选，单轮失败不终止后续采样。",
    verification: "逐轮核对 endpoint、时间、耗时和错误，不只读取最后成功项。",
  };
  if (action === "verify") return {
    ok: true,
    command: "observability verify",
    usage: `${entry} --config <owning-YAML> observability verify --over-api <absolute-http(s)-URL> [--json]`,
    options: common,
    behavior: "通过正式 broker 执行只读 SQL CTE 夹具，不读取业务记录或写表。",
    verification: "核对全部夹具通过；夹具成功不替代真实窗口的服务质量与成本证据。",
  };
  if (action === "configure") return {
    ok: true,
    command: "observability configure",
    usage: `${entry} --config <owning-YAML> observability configure --file <settings.json> [--confirm] [--json]`,
    options: {
      "--config": "必填；要修改的 owning YAML",
      "--file": "必填；JSON 对象，合并 observability 字段",
      "--confirm": "执行确认；省略时只预览，不写文件或重启服务",
      "--json": jsonOption,
    },
    behavior: "只写本地 owning YAML；确认后需要按项目 CLI 重启 API 才生效。",
    verification: "核对 settings、changes、restartRequired 和实际配置回读；预览不能当作已应用。",
  };
  throw new Error(`unknown observability operation ${action}; run observability --help to choose a supported operation`);
}

export function operationHelp(args: string[]): Record<string, unknown> | null {
  const position = (first: string, second?: string): number => args.findIndex((item, index) => item === first && (second === undefined || args[index + 1] === second));
  if (position("profit","daily") >= 0 || position("profit","daily-facts") >= 0) {
    const facts = position("profit","daily-facts") >= 0;
    const command = facts ? "profit daily-facts" : "profit daily";
    return {ok:true, command,
      usage:`${entry} ${command} ${facts ? "--day YYYY-MM-DD" : "[--day YYYY-MM-DD]"} --over-api <absolute-http(s)-URL> [--json]`,
      options:{"--config":configOption,"--day":facts ? "必填，指定业务日" : "默认取监控时区的今天",
        "--over-api":overApiOption,"--json":jsonOption},
      behavior:facts ? "只读支付、微信、采购导入与余额回放。完整核算用 profit daily。" : "一次读取自然日经营报告。用量估值另查 observability margin。",
      verification:"核对 asOf、dayComplete、wechat.estimatedAdjustments、replay 和 warnings。未知金额不可按零计算。"};
  }
  if (position("web", "review") >= 0) return webReviewHelp();
  if (position("web", "screenshot") >= 0) return webScreenshotHelp();
  const actionAfter = (start: number, actions: readonly string[]): string | undefined => args.slice(start + 1).find((item) => actions.includes(item));
  if (position("scores", "pool-quality") >= 0 || position("scores", "pool-quality-refresh") >= 0) {
    const refresh = position("scores", "pool-quality-refresh") >= 0;
    const command = refresh ? "scores pool-quality-refresh" : "scores pool-quality";
    return {ok:true, command,
      usage:`${entry} ${command} ${refresh ? "[--wait]" : ""} [--scope <configured-scope>] --over-api <absolute-http(s)-URL> [--json]`,
      options:{"--config":configOption,"--scope":scopeOption,"--over-api":overApiOption,"--json":jsonOption,
        ...(refresh ? {"--wait":"追踪原工作流，回读指定作用域，默认 codex。进度输出到 stderr。"} : {})},
      behavior:refresh ? "提交一次全池采样。scope 只选择等待后的读数。未等待时仅返回提交回执。" : "只读最近一次采样，默认 codex。",
      verification:"核对 sampledAt、sampleStale、failureRate 和 ttftP95Ms。等待失败按原 workflowId 查询，不重复提交。"};
  }
  const idleProbe = position("accounts", "idle-probe");
  const observability = args.indexOf("observability");
  if (observability >= 0 && args[observability + 1] && !args[observability + 1]!.startsWith("-")) {
    return observabilityActionHelp(args[observability + 1]!);
  }
  if (position("accounts", "inspect") >= 0) return accountInspectHelp();
  if (position("workflow", "status") >= 0) return workflowStatusHelp();
  if (position("reads", "runtime") >= 0) return readsRuntimeHelp();
  if (position("reads", "query") >= 0) return readsQueryHelp();
  if (position("gateway","verify-retirement") >= 0) return {ok:true,command:"gateway verify-retirement",
    usage:"gateway verify-retirement --account-id <id> --model <exact-id> --over-api <absolute-http(s)-URL> [--json]",
    behavior:"仅用已绑定的独立测试分组。先确认原生准入收敛，再检查模型目录和两种 HTTP 接口的退役错误。不创建凭据，不发送推理内容。"};
  if (position("config","add-scope") >= 0) return {ok:true, command:"config add-scope", usage:"config add-scope --scope <name> --file <YAML> [--confirm]", behavior:"从 YAML 预览新增指定作用域，确认后仅写本地 owning YAML。已存在的不同策略不覆盖。"};
  if (position("config","upstream-margin") >= 0) return {ok:true,command:"config upstream-margin",
    usage:"config upstream-margin --file <policy.json> [--confirm] [--json]",
    behavior:"预览完整策略 mode (observe/enforce)、windowHours、recentHours、minRequests、minLossCny。确认后仅替换本地 YAML 的 quotaMonitor.upstreamMargin。",
    verification:"热加载后用 observability upstream-margin 核对策略及自动采样窗口。"};
  if (position("config","wallet-reviews") >= 0) return {ok:true,command:"config wallet-reviews",
    usage:"config wallet-reviews --file <reviews.json> [--confirm] [--json]",
    behavior:"预览完整的钱包计价、单次用量和历史差异核查清单。--confirm 只替换本地 YAML 的 quotaMonitor.walletReviews，不改账本。",
    verification:"重载后用 upstreams quota-monitor reconcile 核对原差额、调整项和剩余差额。"};
  if (position("config","economics") >= 0) return {ok:true, command:"config economics",
    usage:"config economics --file <json> [--confirm] [--json]",
    behavior:"可传 wechatPricing（entries 按入账 ID、用户、额度和实付匹配，recurring 按用户、额度和起始 ID 估算，两表整体替换）、codexCostWeight、balanceUnitCny 或 accountCostCnyPerApiUsd（账号 ID 到原始 API 美元人民币单价的完整映射，{} 清空）。默认预览，确认后写入本地 YAML，重启 API 生效。不改变支付设置。也可单独传 walletCnyPerApiUsd（单个 HTTPS 钱包地址到正数汇率的映射），仅更新账本中该钱包，后续采样直接读取。",verification:"钱包汇率用 upstreams usage --accounts <ID> 和 upstreams list 回读同步费率。其他配置用 native start --component api --no-build 后核对调度 plan、priority history 和用户用量。"};
  if (position("config","subscription-retirements") >= 0) return {ok:true, command:"config subscription-retirements",
    usage:"config subscription-retirements --file <policy.json> [--confirm] [--json]",
    behavior:"预览或替换 owning YAML 的订阅退役策略。JSON 含 groupIds、models 和可选 edgeConfig。指定边缘配置时同步安装提示。清空需传空数组和空映射。热加载后另用 gateway service-policy 核对原生分组准入。"};
  if (position('pelican','audit') >= 0) return {
    ok:true, command:"pelican audit",
    usage:"pelican audit [--id <slot-or-zoned-ISO,...>] --over-api <absolute-http(s)-URL> [--json]",
    behavior:"在采样主机只读核对绘图、独立指纹、非监控流量和相邻调度。默认最新，可逗号分隔多个毫秒标识或带时区时间，如 2026-12-26T01:00+08:00。不触发采样。",
    verification:"先核对 slot 和请求模型，再看 drawing、fingerprint、traffic 和 priority。missing 或 ambiguous 时不归因，未完成窗口仅表示已观测用量。",
  };
  if (position('pelican','inspect') >= 0) return {ok:true,command:'pelican inspect',usage:'pelican inspect [--id <slot>] [--json]',behavior:'默认只读最新一条，返回最近成功与失败标识、退避配置、尝试结果、原文长度及恢复判定。按 lastFailure 传 --id 定位旧失败。不返回原文，不请求模型。'};
  if (position('pelican','fingerprint') >= 0) return {ok:true,command:'pelican fingerprint',usage:'pelican fingerprint --id <slot> [--confirm]',behavior:'默认预览。确认后仅为缺少指纹的已完成作品补采同组指纹，独立选路，消耗渠道额度。按采样标识核对结果，不重新绘图。'};
  if (position('pelican','collect') >= 0) return {ok:true,command:'pelican collect',usage:'pelican collect [--confirm]',behavior:'默认预览。确认后使用本地画廊配置追加一张真实作品和指纹，消耗渠道额度。按返回的实际时间核对画廊，保留整点记录。'};
  if (position('config','pelican') >= 0) return {ok:true,command:'config pelican',usage:'config pelican --file <yaml> [--confirm]',behavior:'写入本地小时画廊分组、模型、推理等级、时限、保留数量及 retryDelaysMs。null 停用。重启 API 生效。'};
  if (position('config','idle-probes') >= 0) return {ok:true, command:'config idle-probes', usage:'config idle-probes --file <scope-policy.json> [--confirm]', behavior:'只修改本地 owning YAML。输入为作用域到 {mode?, models?, enabled?, intervalSeconds?, candyMinimumPasses?, fingerprintBatchSize?, fingerprintHotEvery?, fingerprintStableEvery?, fingerprintIdleWindowSeconds?, fingerprintIdleIntervalSeconds?, fingerprintThresholdPercent?, hotAccountWindowSeconds?, hotAccountMinimumRequests?, hotAccountProbeSlots?, hotAccountRecoverySlots?, hotAccountRecoveryPasses?} 的对象，默认预览。指纹仅用于自动 Codex 糖果题，每轮前 N 个账号有采集资格，0 关闭，启用需设置信心阈值（整数百分比）。热门席位要求全员具备采集资格。热门检测启用时可成对设置热门和稳定低流量账号的采集间隔（按账号入选轮次，1 至 1000，后者不小于前者）。两项均为 1 恢复全测。历史低分普通轮转账号可设置无业务窗口 fingerprintIdleWindowSeconds（60 至 86400 秒）及指纹间隔 fingerprintIdleIntervalSeconds（0 至 86400 秒，0 取消），保留恢复检测和异常加测。关闭热门检测停用分档。Codex 糖果题使用最近 5 次有效判题，完整通过门槛为 2 到 5 次。未列出的字段保持原状。重新加载服务后核对调度计划。'};
  if (position('config','web-profiles') >= 0) return {
    ok:true, command:'config web-profiles', usage:`${entry} --config <owning-YAML> config web-profiles [--confirm] [--json]`,
    behavior:'预览示例 YAML 中的页面验收配置。--confirm 补齐缺少的页面和附加视口，同步同路径页面的就绪选择器，清理已退役的内置独立毛利页。保留已有视口、登录配置和自定义路径。',
    verification:'再次预览，确认 changes 为空。使用 web review 核对首屏和截图。'
  };
  if (position('config','ranking-internal-users') >= 0) return {ok:true, command:'config ranking-internal-users', usage:'bun skills/api2business/scripts/api2business-cli.ts --config <owning-YAML> config ranking-internal-users --file <identities.json> [--confirm] [--json]', behavior:'输入是用户名、完整邮箱或邮箱本地部分组成的 JSON 字符串数组，也可用 {identities, relayApiKeyIds} 排除中转密钥的重复用量；默认预览，--confirm 通过唯一受控入口写入 ranking.internalIdentities。身份值不出现在回执中。', verification:'预览和变更回执只披露账号数量，不输出身份。确认写入后按项目 CLI 重启 API 并核验新配置生效。'};
  if (position("accounts", "combo-probe") >= 0) return {
    ok: true, command: "accounts combo-probe", usage: "accounts combo-probe --scope <configured-scope> --accounts <ids> [--mode mixed|functions] [--model <id>] [--json]",
    behavior: "L0 多工具题校验算术、同轮双工具、回执与缓存。失败只报告 toolIssues，不触发单工具探针。mixed 默认；functions 是双普通函数对照。",
  };
  if (position("accounts", "tool-probe") >= 0) return {
    ok: true, command: "accounts tool-probe",
    usage: "accounts tool-probe --scope <configured-scope> --accounts <ids> [--model <id>] [--mode exec|submit_sum|submit_product|codex-custom|codex-candy|function] [--json]",
    behavior: "L0 独立单工具题。codex-candy 为固定黑袋摸糖题，仅限 Codex，自动探活可另行配置。调用、答案与回执正确即通过。只观察回执轮缓存，未命中或未知不判错。标准模式跨作用域，codex-custom（默认）及 function 限 codex。",
  };
  if (idleProbe >= 0) return idleProbeHelp(actionAfter(idleProbe + 1, idleProbeActions));
  const quotaMonitorSample = position("upstreams", "quota-monitor");
  if (quotaMonitorSample >= 0 && args[quotaMonitorSample + 2] === "reconcile") return {
    ok:true, command:"upstreams quota-monitor reconcile",
    usage:`${entry} upstreams quota-monitor reconcile [--days 1|3|7] [--accounts <ids>] [--include-records] --over-api <absolute-http(s)-URL> --json`,
    behavior:"只读钱包实扣下限与 Sub2API 应扣，默认近 24 小时，明细按观测区间列出有变动或请求的记录。",
    verification:"每次余额上涨按净增记充值。核对实际覆盖时间、原差额、核查调整和剩余正差额。--accounts 另读所选上游逐日统计，空数组代表缺证。正差额不能证明密钥泄露。",
  };
  if (quotaMonitorSample >= 0 && args[quotaMonitorSample + 2] === "flow") return {
    ok:true, command:"upstreams quota-monitor flow",
    usage:`${entry} upstreams quota-monitor flow [--days 1..30] [--include-records] --over-api <absolute-http(s)-URL> --json`,
    behavior:"只读最近若干天（默认 7 天）各钱包成功余额的上升与下降，按当次估值换算。明细包含非零变动。",
    verification:"对照首末余额、来源时间、明细和独立充值账本。上涨不能直接认定为实付。",
  };
  if (quotaMonitorSample >= 0 && args[quotaMonitorSample + 2] === "sample") return quotaMonitorSampleHelp();
  const scheduling = args.indexOf("upstream-scheduling-v2");
  if (scheduling >= 0) {
    const action = actionAfter(scheduling, schedulingActions);
    const modelSync = action === "model-sync" ? args.indexOf("model-sync") : -1;
    return upstreamSchedulingV2Help(action, action === "model-sync"
      ? actionAfter(modelSync, ["plan", "run", "history"])
      : undefined);
  }
  const scores = position("scores", "rank");
  if (scores >= 0) return scoreRankHelp();
  for (const action of ["aggregate", "diagnose", "cooldowns", "list", "inspect", "commit-stage"] as const) {
    if (position("errors", action) >= 0) {
      if (action === "aggregate") return errorsAggregateHelp();
      if (action === "diagnose") return errorsDiagnoseHelp();
      if (action === "cooldowns") return errorsCooldownsHelp();
      if (action === "list") return errorsListHelp();
      if (action === "inspect") return errorsInspectHelp();
      return errorsCommitStageHelp();
    }
  }
  const modelsSync = position("upstreams", "models");
  if (modelsSync >= 0 && args[modelsSync + 2] === "sync") return upstreamWriteHelp("models sync");
  for (const action of ["recover", "status", "update", "group-sync"] as const) {
    if (position("upstreams", action) >= 0) return upstreamWriteHelp(action);
  }
  const modelAlias = position("upstreams", "model-alias");
  if (modelAlias >= 0) return modelAliasHelp();
  if (position("upstreams", "benchmark-status") >= 0) return upstreamBenchmarkStatusHelp();
  if (position("upstreams", "benchmark-history") >= 0) return upstreamBenchmarkHistoryHelp();
  if (position("upstreams", "benchmark") >= 0) return upstreamBenchmarkHelp();
  if (position("upstreams", "usage") >= 0) return upstreamsUsageHelp();
  const usageCache = position("upstreams", "usage-cache");
  if (usageCache >= 0 && args[usageCache + 2] !== "restore") return upstreamsUsageCacheHelp();
  if (position("upstreams", "recharge-candidates") >= 0) return rechargeCandidatesHelp();
  const upstreams = args.indexOf("upstreams");
  if (upstreams >= 0) {
    const knownActions = new Set(["list", "capacity", "usage", "models", "model-alias", "usage-cache",
      "quota-summary", "quota-monitor", "recharge-candidates", "benchmark", "benchmark-status",
      "benchmark-history", "template", "initialize", "isolation", "create", "update", "recharge",
      "recharge-status", "recover", "pause", "status"]);
    const firstAction = args[upstreams + 1];
    if (firstAction && !firstAction.startsWith("-") && !knownActions.has(firstAction)) {
      throw new Error(`unknown upstreams operation ${firstAction}; run upstreams --help to choose a supported operation`);
    }
    const action = actionAfter(upstreams, ["create", "initialize", "template", "list"] as const);
    if (action === "create") return upstreamCreateHelp();
    if (action === "initialize") return upstreamInitializeHelp();
    if (action === "template") return upstreamTemplateHelp();
    if (action === "list") return upstreamListHelp();
    return upstreamsGroupHelp();
  }
  return null;
}

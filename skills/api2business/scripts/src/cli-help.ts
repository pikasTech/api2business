const observabilityHelp={ok:true,commands:[
  'observability configure --file settings.json [--confirm] (合并所给字段，默认预览；--confirm 写入后重启 API)',
  'observability followup --id UUID --scope NAME[,NAME...] [--resume] [--workflow-id ID] [--only SOURCE[,SOURCE...]] [--summary] --over-api <absolute-http(s)-URL> --json [--brief] (复用报告 ID 补查)',
  'observability patrol --scope NAME[,NAME...] --start ISO --end ISO --over-api <absolute-http(s)-URL> --json [--brief] (固定窗口报告、渠道告警、Codex 下的 UltraFast 分组、快照和七日探活成本)',
  'observability report [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--include-records] (default: last 2 hours)',
  'observability web-performance --help (按来源、版本查看首屏与实绘时间，支持 --summary)',
  'observability consumption-stalls [--start ISO --end ISO] --over-api <absolute-http(s)-URL> (只读两窗消耗停滞与独立告警读模型)',
  'observability upstream-margin --over-api <absolute-http(s)-URL> (只读上游自动核算、停调和恢复评估)',
  'observability funding --start ISO --end ISO --over-api <absolute-http(s)-URL> [--file <json>] [--affected-only|--include-records] (核对微信入账)',
  'observability margin [--days 7|30] [--check] --over-api <absolute-http(s)-URL> [--include-records] (刷新销售用量毛利与自用成本)',
  'observability costs [--start ISO --end ISO] --over-api <absolute-http(s)-URL> [--include-records] (默认过去七天逐日实际成本、共享钱包余额及缺失记录)',
  'observability probe-costs [--days 1..90 [--end ISO] | --start ISO --end ISO [--scope NAME]] --over-api <absolute-http(s)-URL> [--json] (默认七天；按配置时区统计探活额度、成本覆盖和分布)',
  'observability verify --over-api <absolute-http(s)-URL> (read-only SQL fixtures, no business records)',
  'observability get --id UUID --over-api <absolute-http(s)-URL> [--include-records] (frozen report)',
  'observability check [--rounds 3] --over-api <absolute-http(s)-URL> (read-only quota/recharge/broker sampling)',
], output:'Default report bounds wallet/cost details to 10 rows, with total and omitted counts. Full report remains available by id. For service-quality attribution, inspect businessLimitBreakdown for identifiable downstream balance limits and ttftBreakdown for model/account TTFT before judging the global SLO.'};

export function isRootHelpRequest(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === "--help" || item === "-h" || item === "--json") continue;
    if (item === "--config" || args[index - 1] === "--config") continue;
    if (!item?.startsWith("-")) return false;
  }
  return true;
}

function help(): Record<string, unknown> {
  return {
    ok: true,
    usage: "bun skills/api2business/scripts/api2business-cli.ts --config config/api2business.example.yaml [--over-api <absolute-http(s)-URL>] <command>",
    commands: [
      "config validate | config upstream-margin --file <policy.json> [--confirm] | config wallet-reviews --file <reviews.json> [--confirm] | config web-profiles [--confirm] | config economics --file <json> [--confirm] | config add-scope --scope <name> --file <YAML> [--confirm] | config idle-probes --file <scope-policy.json> [--confirm] | config ranking-internal-users --file <identities.json> [--confirm]",
      "backend check",
      "scores get|refresh|rank [--calls N] [--account <id-or-name>] [--group <id-or-exact-name>]|aggregate-smoke",
      "scores pool-quality-refresh [--wait --scope <configured-scope>] --over-api <absolute-http(s)-URL>",
      "scores pool-quality [--scope <configured-scope>] [--platform <same scope>] --over-api <absolute-http(s)-URL> (default codex)",
      "upstream-scheduling-v2 review --since ISO [--summary] [--scope codex] [--accounts ids] [--rounds N] --over-api <absolute-http(s)-URL>",
      "upstream-scheduling-v2 verify --since ISO [--scope name,...] [--rounds N] --over-api <absolute-http(s)-URL>",
      "upstream-scheduling-v2 scopes|plan [--scope <configured-scope>] --over-api <absolute-http(s)-URL> (read-only; Codex phase first)",
      "upstream-scheduling-v2 snapshot [--scope <configured-scope>] [--refresh|--cache-only] [--summary] --over-api <absolute-http(s)-URL> (read-only read-model query; default cache with background refresh)",
      "upstream-scheduling-v2 priority-run --scope <configured-scope> [--confirm] --over-api <absolute-http(s)-URL> (manual priority adjustment)",
      "upstream-scheduling-v2 model-sync plan|run|history [--scope <configured-scope>] [--accounts id,...] [--confirm] --over-api <absolute-http(s)-URL>",
      "reads status --over-api <absolute-http(s)-URL>",
      "reads runtime --group <positive-id> --platform openai|anthropic|grok|deepseek|opencode_go|command_code|gemini --over-api <absolute-http(s)-URL> (read-only live availability/concurrency/native version)",
      "observability patrol|followup|report|web-performance|margin|funding|costs|probe-costs|get|check|configure --help",
      "errors aggregate [--start ISO --end ISO] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>] [--model <exact-id>]",
      "errors diagnose [--start ISO --end ISO] [--request-id <request-id>] [--model <exact-id>] [--limit N] [--top N] [--account <id-or-name>] [--group <id-or-exact-name>]",
      "errors cooldowns [--since <ISO>] [--until <ISO>] [--limit N] [--account <id-or-name>] [--model <exact-id>]",
      "errors inspect --request-id <request-id>",
      "errors commit-stage --request-id <request-id>",
      "errors list [--limit N] [--start ISO --end ISO]",
      "errors external-cutoff-match [--limit N]",
      "errors get --request-id <request-id>",
      "reads query --file <broker-read-request.json> --over-api <absolute-http(s)-URL> (read-only broker)",
      "users impact --start <ISO> --end <ISO> [--affected-only]",
      "users balance-liability --over-api <absolute-http(s)-URL>",
      "profit daily-facts --day YYYY-MM-DD --over-api <absolute-http(s)-URL>",
      "profit daily [--day YYYY-MM-DD] --over-api <absolute-http(s)-URL> (default: today in configured timezone)",
      "lottery status|draw|reset",
      "records list|delete",
      "credit test",
      "api smoke --over-api <absolute-http(s)-URL>",
      "web screenshot --help (单页、连拍、局部截图)",
      "web review --help (全站首屏、指定页面、同窗遥测和失败续采)",
      "workflow status --id <workflow-id> --over-api <absolute-http(s)-URL>",
      "priority history --over-api <absolute-http(s)-URL> [--scope <configured-scope>] [--account <positive-id>]",
      "accounts import --file <json|ndjson|zip> --unit-cost-cny <CNY> [--plan-type k12|plus|team|free] [--priority 1 --capacity 3 --rate-multiplier 1000 --groups 2,3 --proxy-id 0] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts status --id <job-id> --over-api <absolute-http(s)-URL>",
      "accounts inspect --accounts <id-or-range,...> --over-api <absolute-http(s)-URL>",
      "config subscription-retirements --file <policy.json> [--confirm]",
      "gateway service-policy [--confirm] --over-api <absolute-http(s)-URL>",
      "gateway verify-retirement --account-id <id> --model <exact-id> --over-api <absolute-http(s)-URL>",
      "accounts models disable-luna --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts delete --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts economics --accounts <id-or-range,...> --cost-cny <amount> (--day YYYY-MM-DD | --start <ISO> --end <ISO>) --over-api <absolute-http(s)-URL>",
      "accounts import-economics --day YYYY-MM-DD [--external-costs-json <json>] --over-api <absolute-http(s)-URL>",
      "accounts oauth-economics [--profile codex|grok] --over-api <absolute-http(s)-URL>",
      "accounts oauth-runtime [--profile codex|grok] [--over-api <absolute-http(s)-URL>]",
      "accounts oauth-runtime-sample --over-api <absolute-http(s)-URL>",
      "accounts idle-probe plan [--accounts <id-or-range,...>] [--scope <configured-scope>] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe review --scope <scope> [--window-minutes N | --since ISO [--until ISO]] [--summary] [--compare] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe verify --scope <scope,...> --since <ISO> --over-api <absolute-http(s)-URL>",
      "accounts idle-probe history [--scope <configured-scope>] [--page N] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe coverage [--scope <configured-scope>] [--window-minutes N] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe reconcile [--accounts <id-or-range,...>] [--scope <configured-scope>] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts idle-probe run [--accounts <id-or-range,...>] [--scope <configured-scope>] [--rounds 1..10] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts math-probe --scope codex|claude|grok|deepseek|opencode|commandcode|gemini --accounts <id-or-range,...> [--model <id>] [--json] (L0 direct CLI; no service required)",
      "accounts tool-probe --scope <configured-scope> --accounts <ids> [--model <id>] [--mode exec|submit_sum|submit_product|codex-custom|codex-candy|function] [--json] (L0 independent single-tool probe)",
      "accounts combo-probe --scope <configured-scope> --accounts <ids> [--model <id>] [--mode mixed|functions] [--json] (L0 direct CLI)",
      "accounts lifecycle detect --day YYYY-MM-DD --plan-type k12|plus [--model <id>] [--confirm] --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire plan [--day YYYY-MM-DD] [--scope pool|day] [--plan-type k12|plus|team|free|all] [--selection dead|all] [--unit-cost-cny CNY] --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire status --id <plan-id> --over-api <absolute-http(s)-URL>",
      "accounts lifecycle retire confirm --id <plan-id> --confirm --over-api <absolute-http(s)-URL>",
      "upstreams list [--page N --search <text>] --over-api <absolute-http(s)-URL>",
      "upstreams capacity --scope <configured-scope> [--capacity <owning-YAML-value>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams usage [--accounts <id-or-range,...>] --over-api <absolute-http(s)-URL>",
      "upstreams models sync --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams model-alias --id <account-id> --model <alias> --upstream-model <upstream-model> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams usage-cache [--accounts <id-or-range,...>] --over-api <absolute-http(s)-URL>",
      "upstreams quota-summary --over-api <absolute-http(s)-URL>",
      "upstreams quota-monitor reconcile [--days 1|3|7] [--accounts <ids>] [--include-records] --over-api <absolute-http(s)-URL> --json",
      "upstreams quota-monitor flow [--days 1..30] [--include-records]|snapshot|sample [--confirm]|measure [--mode source|snapshot --rounds N] --over-api <absolute-http(s)-URL>",
      "upstreams recharge-candidates [--json] --over-api <absolute-http(s)-URL>",
      "upstreams benchmark [--id <account-id> --model <id> --confirm] --over-api <absolute-http(s)-URL>",
      "upstreams benchmark-status --id <benchmark-run-id> --over-api <absolute-http(s)-URL>",
      "upstreams benchmark-history --id <account-id> [--limit 20] --over-api <absolute-http(s)-URL>",
      "upstreams usage-cache restore --id <account-id> --base-url <https-url> --remaining-usd <USD> --since <original-observed-ISO-time> --confirm --over-api <absolute-http(s)-URL>",
      "upstreams template [--accounts <id-or-range,...>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams initialize --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL> (模板、探活及 Codex 强制 Responses)",
      "upstreams isolation --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams create --platform openai|grok|anthropic|deepseek|gemini --base-url <https-url> --suffix <name> --groups <id,id,...> [--pool-mode true|false] [--rate <temporary CNY/API_USD>] [--priority N --capacity N --recharge-cny CNY] --api-key-stdin [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams group-sync --source-group <ID-or-name> --target-group <ID-or-name> --mode add|remove [--platform <platform>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams update --id <account-id> [--base-url <https-url>] [--suffix <name>] [--rate <CNY/API_USD>] [--groups <id,id,...>] [--template-only] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams recharge --base-url <https-url> --recharge-cny <CNY> [--idempotency-key <key>] [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams recharge-status --id <workflow-id> --over-api <absolute-http(s)-URL>",
      "upstreams recover --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams pause --accounts <id-or-range,...> [--confirm] --over-api <absolute-http(s)-URL>",
      "upstreams status --id <workflow-id> [--summary --json] --over-api <absolute-http(s)-URL>",
      "payments alipay-revenue (--day YYYY-MM-DD | --period YYYY-MM) --over-api <absolute-http(s)-URL>",
      "cash ledger [--period YYYY-MM --page N] --over-api <absolute-http(s)-URL>",
      "cash add --day YYYY-MM-DD --direction income|expense --category <name> --amount-cny <CNY> --description <text> --confirm --over-api <absolute-http(s)-URL>",
      "bugteam login|balance|inventory --product <id> --quantity N|shelves --product <id>|cost-monitor get [--include-records]|sample|pickup order-create|order-status|download|push|take|recoveries list|recoveries claim|redeem",
      "bugteam public-recovery health|status|reclaim|download --base-url <https-origin> --card-code-stdin [--mode 401] [--confirm] [--output <path>]",
      "bugteam public-recovery start --account-id <Sub2API账号ID> --base-url <https-origin> --output <path> --plan-type <type> --confirm（仅创建作业并冻结原账号配置；新账号固定按 ¥0.01 记账）",
      "bugteam public-recovery import --account-id <原OAuth账号ID> --file <已下载JSON> --plan-type <type> --confirm（保留原账号并创建复活副本，固定按 ¥0.01 记账）",
      "bugteam public-recovery status|logs|continue|retry --id <job-id> [--stage health|reclaim|status|download|import-submit|import-status|verify] [--card-code-stdin] [--confirm]",
      "bugteam purchase-import options|create --quantity N [--priority 1 --capacity 16 --rate-multiplier 1000 --groups 2,3 --proxy-id 0] [--confirm] --over-api <absolute-http(s)-URL>|status --id <job-id> --over-api <absolute-http(s)-URL>",
      "pelican audit [--id <slot-or-zoned-ISO,...>] --over-api <absolute-http(s)-URL> [--json]",
      "pelican inspect [--id <slot>] | pelican collect [--confirm] | pelican fingerprint --id <slot> [--confirm]",
      "config pelican --file <yaml> [--confirm]",
      "native start|stop|status|logs [--component all|api|worker|web] [--tail N] [--no-build for start]",
    ],
    output: "k8s-style text by default; add --json for machine output",
  };
}

export async function cliHelp(args: string[]): Promise<Record<string, unknown>> {
  if (!args.length) return help();
  const { historicalBalanceHelp, nativeHelp, operationHelp, priorityHistoryHelp, upstreamsUsageHelp } = await import("./operation-help");
  const selectedOperationHelp = operationHelp(args);
  if (selectedOperationHelp) return selectedOperationHelp;
  if (args.some((item, index) => item === "priority" && args[index + 1] === "history")) return priorityHistoryHelp();
  if (args.some((item, index) => item === "upstreams" && args[index + 1] === "capacity")) {
    return { ok: true, command: "upstreams capacity",
      usage: "bun skills/api2business/scripts/api2business-cli.ts --config <owning-YAML> upstreams capacity --scope <configured-scope> [--capacity <owning-YAML-value>] [--confirm] --over-api <absolute-http(s)-URL> [--json]",
      behavior: "默认预览；--confirm 读取该作用域全部分组成员，批量写入 owning YAML 的 accountCapacity，并逐账号回读。",
      boundary: "该命令只设置每个账号的原生 concurrency，不创建分组级全局并发门，也不修改其他作用域。",
    };
  }
  if (args.includes("native")) return nativeHelp(args[args.indexOf("native") + 1]);
  if (args.some((item, index) => item === "upstreams" && args[index + 1] === "usage")) return upstreamsUsageHelp();
  if (args.some((item, index) => item === "upstreams" && args[index + 1] === "usage-cache" && args[index + 2] === "restore")) return historicalBalanceHelp();
  if (args.includes("gateway")) return { ok: true,
    commands: ["gateway service-policy [--confirm] --over-api <absolute-http(s)-URL> [--json]"],
    behavior: "默认预览原生准入和订阅退役名单。--confirm 提交异步作业，再用 workflow status 查询终态。--json 展开分组。",
  };
  if (args.includes("observability")) return observabilityHelp;
  if (isRootHelpRequest(args)) return help();
  return {
    ok: false,
    error: "operation_help_not_found",
    command: args.filter((item) => item !== "--help" && item !== "-h").join(" "),
    next: "run the root --help command to choose a supported operation; operation help never falls back to the full command table",
  };
}

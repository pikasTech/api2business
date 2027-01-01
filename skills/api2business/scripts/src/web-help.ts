export function webReviewHelp() {
  return {
    ok: true, command: "web review",
    usage: "bun skills/api2business/scripts/api2business-cli.ts web review --over-api <absolute-http(s)-URL> [--profile NAME[,NAME...]] [--screen mobile|desktop] [--rounds N] [--output DIR] [--json]",
    options: {
      "--profile": "默认按 YAML 路径和片段去重后覆盖全站。可指定多个页面。",
      "--screen": "默认分别从桌面和手机尺寸导航，桌面兼采附加布局。指定一种尺寸只测该尺寸。",
      "--scope": "逗号分隔的已启用作用域，省略页面时只测上游调度。",
      "--days": "直接打开用户用量的 7 或 30 天曲线，等待对应时间窗。省略页面时只测用户用量。",
      "--rounds": "每个组合独立导航的次数，默认 1，范围 1 到 30。单页连拍用 web screenshot。",
      "--output": "新建本次采集的绝对目录，省略时自动分配。进度及报告见目录内 review.json。",
      "--resume": "搭配 --output 原目录，核验中断后完成的报告和截图，只补缺失、失败或损坏项。",
      "--json": "返回逐项记录、汇总、异常和时窗遥测。默认显示简表。",
    },
    behavior: "只读正式入口。依次采集，临时登录仅在内存中复用。每次落盘，最后读取同窗网页遥测。不会提交业务操作或发邮件。",
    verification: "先核对未完成、失败、异常和缺失指标，再按路径核图。捕获成功与业务可用分开判断，窗口遥测不等于本批访问。",
  };
}

export function webScreenshotHelp(): Record<string, unknown> {
  return {
    ok: true, command: "web screenshot",
    usage: "bun skills/api2business/scripts/api2business-cli.ts --over-api <absolute-http(s)-URL> web screenshot [options]",
    options: {
      "--days": "ranking 专用，7 或 30。直达对应趋势，等待该窗口渲染并自动采集完整页面，按天数分开保留。",
      "--screen": "mobile 或 desktop，在目标尺寸直接导航并测量首屏。省略时采集全部尺寸。",
      "--profile": "使用 YAML 配置的桌面、紧凑桌面与手机视口。省略时使用 defaultSmokeProfile",
      "--id": "巡检页读取冻结报告 ID；用于复验同一窗口",
      "--account": "巡检页筛选包含此账号的钱包",
      "--scope": "owning YAML 中已启用的作用域（含自定义 scope）",
      "--session-ttl-seconds": "独立验收会话的正整数期限，必须短于部署配置；省略时使用正式登录会话",
      "--burst-count": "同页截图 1..30 帧；多帧使用 --screen 指定尺寸，默认桌面",
      "--burst-interval": "帧间隔 200ms..10s；默认 1s",
      "--manifest": "完整原始事件的绝对文件路径；父目录不存在时自动创建",
      "--selector": "settle 之后按 CSS 裁切元素；折下表格用它取景，不判定业务通过",
      "--click-selector": "等待前点击展示控件，可重复传入，按顺序逐个等待并点击。",
      "--full-page": "采集完整页面高度；不展开页面内部的独立滚动容器",
      "--json": "结构化回执；Cookie 和 Secret 不输出",
    },
    behavior: "从目标尺寸直接导航。登录页使用未登录浏览器，业务页使用独立临时会话。每次采集使用独立目录。",
    verification: "先看 process、diagnostics 和 measurement，再核对 retainedScreenshots。批量采集用 web review。",
    evidence: "默认回执保留有界失败请求；retainedScreenshots 按 profile 和 scope 保留 PNG。截图与原始事件不自动判定业务成功",
  };
}

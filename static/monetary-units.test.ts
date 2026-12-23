import { scopeLabel } from './scheduling-summary.js';
import { decimal, fullTime } from "./format.js";
import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { balanceNumber } from "./balance-format.js";
import { historyChartMarkup } from "./history-chart.js";
import { buildSupplierQualityAssets } from "./upstream-quality-assets.js";
import { sampleTimeDisplay } from "./sample-time.js";
import { sortTableRows } from "./table-sort.js";

const markup = await Bun.file(new URL("./upstream-scheduling-v2.html", import.meta.url)).text();
const headers = markup.split('id="v2-account-table"')[1].split('</thead>')[0];
function column(key: string) {
  const index = [...headers.matchAll(/<th\b[^>]*>/g)].findIndex(m => m[0].includes('data-sort-key="' + key + '"'));
  if (index < 0) throw new Error("Missing score column " + key);
  return index + 1;
}

test("score and priority lead the account table, followed by identity and probe results", () => {
  expect(["score", "priority", "accountName", "candy"].map(column)).toEqual([1, 2, 3, 4]);
  const width = [...headers.matchAll(/<th\b/g)].length;
  expect(markup).toContain('id="v2-account-body"><tr><td colspan="' + width + '"');
});

async function renderer() {
  const source = await Bun.file(new URL("./upstream-scheduling-v2.js", import.meta.url)).text();
  const nodes = new Map<string, { textContent: string; innerHTML: string; disabled: boolean }>();
  const node = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent: "", innerHTML: "", disabled: false });
    return nodes.get(selector)!;
  };
  const context: any = {
    decimal, fullTime, scopeLabel,
    document: { querySelector: node }, balanceNumber, buildSupplierQualityAssets,
    historyChartMarkup, sampleTimeDisplay, sortTableRows,
    renderProbeCacheSummary: () => {}, renderDonut: () => {}, renderHistoryChart: (svg: any, points: any[], options: any) => { svg.innerHTML = historyChartMarkup(points, options) }, updateTableSortHeaders: () => {},
  };
  runInNewContext(source.replace(/^import .*$/gm, "").replace("export async function", "async function")
    + "\nthis.render = { state, renderQuota, renderAccounts, renderProbeHistory, accountSortValue };", context);
  return { node, ...context.render };
}

test("V2 renders converted CNY balances while output and hourly usage remain USD", async () => {
  const view = await renderer();
  // A non-unit valuation makes a relabelled dollar value distinguishable from CNY.
  view.renderQuota({
    totalRemainingCny: 70, schedulableRemainingCny: 35, consumedCny: 14, apiAmountUsd: 123.456,
    realtimeCostCnyPerApiUsd: 0.2, sampleRealtimeCostCnyPerApiUsd: 0.3,
    history: ["2026-10-16T00:00:00Z", "2026-10-16T00:10:00Z"].map(sampledAt => ({
      sampledAt, sampleApiAmountUsdPerHour: 12.5, rollingApiAmountUsdPerHour: 25,
      sampleRealtimeCostCnyPerApiUsd: 0.3, realtimeCostCnyPerApiUsd: 0.2 })),
  });
  expect(view.node("#v2-quota-total").textContent).toBe("¥70.00");
  expect(view.node("#v2-quota-consumed").textContent).toBe("¥14.00");
  expect(view.node("#v2-quota-output").textContent).toBe("$123.456");
  expect(view.node("#v2-quota-sample-speed").textContent).toBe("$12.500");
  expect(view.node("#v2-quota-rolling-speed").textContent).toBe("$25.000");
  expect(view.node("#v2-quota-realtime-cost").textContent).toBe("¥0.2000/API 美元");
  const speedChart = view.node("#v2-quota-balance-chart").innerHTML;
  expect(speedChart).toContain("API 美元 / 小时");
  expect(speedChart).toContain("$12.500");
  expect(speedChart).not.toContain("人民币");
  expect(view.node("#v2-quota-cost-chart").innerHTML).toContain("人民币 / API 美元");
  expect(view.node("#v2-quota-cost-chart").innerHTML).toContain("¥0.3000");

  view.state.accounts = [{ accountId: 1, accountName: "https://wallet.test", quotaCacheStatus: "cached",
    quota: { unit: "USD", remaining: 10 }, accountBalanceCny: 70,
    usage: { apiAmountUsd: 42, costRateCnyPerApiUsd: 0.2 } }];
  view.renderAccounts();
  const cells = view.node("#v2-account-body").innerHTML.split("<td");
  expect(cells[column("balance")]).toContain("¥70.00");
  expect(cells[column("balance")]).not.toContain("$10.000");
  expect(cells[column("cost")]).toContain("¥0.2000/API 美元");
  expect(cells[column("output")]).toContain("$42.000");
});

test("Codex shows combined failures with separate wrong and abnormal counts", async () => {
  const view = await renderer();
  view.state.accounts = [
    {accountId:1, candy:{penalty:36}, candyAttempts:{total:5,wrong:1,abnormal:2,reasons:{protocol:1,"upstream-billing":1},excluded:{billing:4}}, candyPromotion:{passed:2,required:3}},
    {accountId:2, candyAttempts:{total:5,wrong:0}, candyPromotion:{passed:5,required:3}},
    {accountId:3, candyPromotion:{passed:0,required:3}}, {accountId:4,candyAttempts:{total:0,excluded:{unknown:1,"platform-billing":2,routing:3}}},
  ];
  view.renderAccounts();
  const html = view.node("#v2-account-body").innerHTML;
  expect(html).toContain("3 / 5");
  expect(html).toContain("通过 2/3");
  expect(html).toContain("答错1 异常2 扣36分");
  expect(html).toContain("协议异常 1 次 · 上游额度不足 1 次");
  expect(html).toContain("未计分 · 平台探活余额不足 4 次");
  expect(html).toContain("暂无计分样本");
  expect(html).toContain("未计分 · 平台计费异常 2 次 · 路由失败 3 次 · 待核实 1 次");
  expect(html).toContain("达标 5 次");
  expect(html).toContain("通过 0/3");
  expect(html.split("candy-progress")).toHaveLength(4);
  expect(html).toContain('class="priority-progress" data-ready="false">通过 2/3');
  expect(html).toContain('class="priority-progress" data-ready="true">达标 5 次');
  expect(html.split("priority-progress")).toHaveLength(4);
});

test("Codex mobile priority labels preserve stopped and unavailable states before progress", async () => {
  const view = await renderer();
  const candyPromotion = {passed:1, required:3};
  view.state.accounts = [{accountId:1, schedulable:false, candyPromotion},
    {accountId:2, currentAvailable:false, candyPromotion}];
  view.renderAccounts();
  const html = view.node("#v2-account-body").innerHTML;
  expect(html).toContain("已停调");
  expect(html).toContain("暂不可用");
  expect(html).not.toContain("priority-progress");
  expect(html.split("通过 1/3")).toHaveLength(3);
});

test("V2 preserves converted CNY debt precision and distinguishes zero from missing money", async () => {
  const view = await renderer();
  view.state.accounts = [-0.000004, 0, null].map((remaining, index) => ({
    accountId: index + 1, quotaCacheStatus: "cached", quota: { unit: "USD", remaining },
    accountBalanceCny: remaining === null ? null : remaining * 7,
    usage: { apiAmountUsd: remaining },
  }));
  view.renderAccounts();
  const rows = view.node("#v2-account-body").innerHTML.split("<tr>").slice(1);
  const cells = rows.map((row: string) => row.split("<td")[column("balance")]);
  expect(cells[0]).toContain("¥-0.000028");
  expect(cells[0]).not.toContain("¥-0.00<");
  expect(cells[1]).toContain("¥0.00");
  expect(cells[2]).not.toContain("¥0.00");
  expect(cells[2]).toContain("—");
  view.renderQuota({ totalRemainingCny: -0.000004, consumedCny: 0, apiAmountUsd: null });
  expect(view.node("#v2-quota-total").textContent).toBe("¥-0.000004");
  expect(view.node("#v2-quota-consumed").textContent).toBe("¥0.00");
  expect(view.node("#v2-quota-output").textContent).toBe("暂不可计算");
});

test("V2 sorts by converted balances and keeps missing valuation distinct from raw dollars", async () => {
  const view = await renderer();
  view.state.accountSort = { key: "balance", direction: "desc" };
  view.state.accounts = [
    { accountId: 1, accountName: "higher-raw-usd", quota: { remaining: 100 }, accountBalanceCny: 10 },
    { accountId: 2, accountName: "higher-cny-value", quota: { remaining: 20 }, accountBalanceCny: 40 },
    { accountId: 3, accountName: "missing-valuation", quota: { remaining: 1000 }, accountBalanceCny: null },
  ].map(row => ({ ...row, quotaCacheStatus: "cached" }));
  view.renderAccounts();
  const html = view.node("#v2-account-body").innerHTML;
  expect(html.indexOf("higher-cny-value")).toBeLessThan(html.indexOf("higher-raw-usd"));
  expect(html.indexOf("higher-raw-usd")).toBeLessThan(html.indexOf("missing-valuation"));
  const missingBalance = html.split("<tr>")[3].split("<td")[column("balance")];
  expect(missingBalance).toContain("—");
  expect(missingBalance).not.toContain("1,000");
  expect(view.accountSortValue(view.state.accounts[0], "balance")).toBe(10);
});

test("V2 makes request quality and missing TTFT evidence explicit in hover details", async () => {
  const view = await renderer();
  view.state.accounts = [{
    accountId: 1502,
    accountName: "https://example.test claude",
    attemptCount: 63,
    successRequests: 10,
    failureRequests: 0,
    failureRate: 0,
    excludedNonUpstreamErrorRequests: 53,
    customerErrorRequests: 53,
    streamSuccessRequests: 0,
    firstTokenSamples: 0,
    firstTokenCoverage: null,
    ttftP95Ms: null,
    failoverRequests: 0,
    failoverRecovered: 0,
    failoverNotTriggered: 0,
    quotaCacheStatus: "cached",
    usage: { apiAmountUsd: 0.016 },
  }];
  view.renderAccounts();
  const html = view.node("#v2-account-body").innerHTML;
  expect(html).toContain("成功响应 10 / 63");
  expect(html).toContain("上游失败 0.0%");
  expect(html).toContain("上游失败 / 切号触发 / 切号恢复：0 / 0 / 0");
  expect(html).toContain("业务/余额拒绝：53");
  expect(html).toContain("TTFT P95：无有效样本");
  expect(html).toContain("成功响应未记录 TTFT");
  expect(html).toContain("metric-help-warning");
});

test("probe history distinguishes replenishment, failed checks and unknown legacy balances", async () => {
  const view = await renderer();
  view.renderProbeHistory({records:[
    { monitorBalance:{balanceUsd:100,replenished:true} },
    { monitorBalance:{checkFailed:true} },
    { monitorBalance:null },
    { monitorBalance:{checkFailed:true,blocked:8} },
    { monitorBalance:{recoveredByReadback:true,replenished:true,balanceUsd:99} },
  ]});
  const html = view.node("#v2-probe-body").innerHTML;
  expect(html).toContain("已补款 · 余额 $100.000");
  expect(html).toContain("探活余额检查失败");
  expect(html).toContain("余额不足 · 未发送 8 题");
  expect(html).toContain("回读确认补款 · 余额 $99.000");
  expect(html).not.toContain("$0.000");
});

test("separates candy evidence, fingerprint penalties and excluded requests", async () => {
  const view = await renderer();
  view.state.accounts = [{accountId:8, candy:{penalty:36}, candyAttempts:{total:5,wrong:0,abnormal:3,
    reasons:{dns:1,unexpected_text:1,receipt_mismatch:1},excluded:{billing:2}},
    fingerprint:{model:'<script>',low:1,valid:5,threshold:0.95,confidence:0.85,penalty:12}}];
  view.renderAccounts();
  const html = view.node("#v2-account-body").innerHTML;
  expect(html).toContain("答错0 异常3 扣36分");
  expect(html).toContain("调用工具时返回了文字 1 次 · 回执不匹配 1 次 · 域名解析失败 1 次");
  expect(html).toContain("指纹低于 95.0% · 1/5 扣12分");
  expect(html).toContain("未计分 · 平台探活余额不足 2 次");
  expect(html).not.toContain("<script>");
});

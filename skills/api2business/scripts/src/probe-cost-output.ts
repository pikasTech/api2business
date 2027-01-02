import {boundedErrorMessage} from "../../../../src/operation-error";

type Row=Record<string,any>;
const amount = (n:unknown) => typeof n==="number" && Number.isFinite(n) ? "¥"+n.toFixed(6) : "未知";
function cost(row?:Row) {
  if (!row) return "未读取";
  if (row.requests===0) return "0 笔";
  const price = row.missingRecords ? "已知 "+amount(row.knownCostCny)+"，缺价 "+row.missingRecords+" 笔"
    : amount(row.costCny);
  return row.requests+" 笔 "+price;
}

export function formatProbeCosts(data:Row) {
  const lines:string[]=[];
  if (data.summary) {
    lines.push(`截至 ${data.asOf}（${data.timezone}）近 ${data.summary.days} 个自然日  ${cost(data.summary)}`);
    for (const day of data.days.slice(-7)) lines.push(day.day+"  "+cost(day)+(day.dayComplete ? "" : "  未结束"));
    lines.push(`最近完整日  ${data.budget.evaluationDay ?? "无记录"}  ${data.budget.status}`);
  } else {
    lines.push(`探活对比  ${data.scope ?? "全部作用域"}  ${data.window?.start ?? "?"} 至 ${data.window?.end ?? "?"}（不含终点）`);
    for (const [label,r] of [["前窗",data.previous],["本窗",data.current]] as const) {
      if (!r) continue;
      lines.push(`${label}  全平台 ${cost(r.total)}  其中 IQ Test ${cost(r.iqTest)}`);
      if (!r.automatic) continue;
      const a=r.automatic, e=r.idleEstimate;
      lines.push(`  自动 ${a.rounds} 轮 ${a.questions} 题  ${cost(a)}  普通 ${cost(a.ordinary)}  指纹 ${cost(a.fingerprint)}`,
        `  手动 ${cost(r.manual)}  其他域 ${cost(r.otherScopes)}  未归因 ${cost(r.unmatched)}`,
        `  自动请求未见账单 ${a.withoutDebit} 条  缺题 ${a.missingQuestions} 道  指纹证据异常 ${r.fingerprint.invalidAccountIds.length} 个账号`);
      if (e.skipped) lines.push(`  免复测 ${e.skipped} 组  匹配 ${e.matched} 组  估算少花 ${amount(e.estimatedAvoidedCny)}`);
    }
    if (data.delta) lines.push(`本窗减前窗  全平台 ${amount(data.delta.totalCostCny)}  自动 ${amount(data.delta.automaticCostCny)}`);
  }
  for (const [stage,error] of Object.entries(data.errors ?? {})) lines.push(stage+" 读取失败  "+boundedErrorMessage(error));
  if (data.error) lines.push(boundedErrorMessage(data.error));
  lines.push("完整分项和缺口请加 --json");
  return lines.join("\n");
}

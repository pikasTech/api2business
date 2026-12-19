type Row = Record<string, unknown>;
type Amount = { groupName: string; apiAmountUsd: number; requestCount: number };
type Window = "1h" | "24h" | "today";

function ranges() {
  return { "1h":new Map<string,Amount>(), "24h":new Map<string,Amount>(), today:new Map<string,Amount>() };
}

function add(target:Map<string,Amount>, groupName:string, amount:number, requests:number) {
  const prior = target.get(groupName);
  if (!prior) target.set(groupName,{groupName, apiAmountUsd:amount, requestCount:requests});
  else {
    prior.apiAmountUsd += amount;
    prior.requestCount += requests;
  }
}

// Never derive supplier cost from a wallet balance or a user price here.
// The source already has one set of priced time buckets per account, with
// each event's original group. Only collapse those buckets for the Web UI.
export function quotaDashboard(input:Row, asOf=Date.now()) {
  if (!Array.isArray(input.accounts) || !Array.isArray(input.rows)) throw Error("额度数据缺少账号或用量");
  const hour = 3600000;
  const beijingStart = Math.floor((asOf+8*hour)/(24*hour))*24*hour-8*hour;
  const accounts = new Map<number, {state:Row; usage:Record<Window, Map<string,Amount>>}>();
  for (const row of input.rows) {
    const id = Number(row.accountId);
    let account = accounts.get(id);
    if (!account) {
      account = {state:{},usage:ranges()};
      accounts.set(id,account);
    }
    const {status,schedulable,tempUnschedulableUntil,rateLimitResetAt,overloadUntil,expiresAt,autoPauseOnExpired} = row;
    account.state = {accountId:id,status,schedulable,tempUnschedulableUntil,rateLimitResetAt,overloadUntil,expiresAt,autoPauseOnExpired};
    for (const point of row.usageBuckets ?? []) {
      const t = Date.parse(point.sampledAt);
      if (!Number.isFinite(t) || t < asOf - 24 * hour || t > asOf) continue;
      const amount = point.apiAmountUsd;
      if (!Number.isFinite(amount)) continue;
      const name = String(point.groupName ?? "");
      const count = Number(point.requestCount ?? 0);
      add(account.usage["24h"],name,amount,count);
      if (t >= asOf - hour) add(account.usage["1h"],name,amount,count);
      if (t >= beijingStart) add(account.usage.today,name,amount,count);
    }
  }
  return {
    ok:true, asOf, accounts:input.accounts,
    rows:Array.from(accounts.values(),({state,usage})=>({
      ...state, usageByRange: {
        "1h":Array.from(usage["1h"].values()), "24h":Array.from(usage["24h"].values()),
        today:Array.from(usage.today.values()),
      },
    })),
  };
}

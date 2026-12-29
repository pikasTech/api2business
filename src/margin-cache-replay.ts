import type { Sub2ApiReadClient } from "./sub2api-read-executor";

type Row = Record<string,unknown>;
export type CacheMix = {groupId:number;model:string;weightedTokens:number;chargedUnits:number};
export function cacheMix(rows: Row[]) {
  const result = new Map<string,CacheMix>();
  for (const {cache_mix} of rows) {
    if (!Array.isArray(cache_mix)) continue;
    for (const r of cache_mix) {
      const key = JSON.stringify([r.group_id,r.model]);
      const item = result.get(key) ?? {groupId:Number(r.group_id),model:String(r.model),weightedTokens:0,chargedUnits:0};
      item.weightedTokens += Number(r.weighted_tokens);
      item.chargedUnits += Number(r.charged_units);
      result.set(key,item);
    }
  }
  return [...result.values()];
}

// This is a scenario, not a reconstruction of every native billing mode.
// Only substitute an explicit, exact-model, flat cache price. Preserve the
// historical sales multipliers, other token charges and other models.
export async function cachePrices(reads: Sub2ApiReadClient, mix: CacheMix[], at: string) {
  const ids = [...new Set(mix.map(m=>m.groupId).filter(id=>id>0))];
  const prices = new Map<string,number>();
  if (!ids.length) return prices;
  const query = await reads.query({
    kind:"upstream-margin.cache",key:"upstream-margin.cache:"+at,priority:"automatic",cacheMode:"bypass-cache",
    sql:`SELECT id,platform,model_pricing FROM groups WHERE deleted_at IS NULL
      AND id IN (SELECT value::bigint FROM jsonb_array_elements_text($1::text::jsonb))`,
    parameters:[JSON.stringify(ids)],
  });
  for (const row of query.rows) {
    if (!Array.isArray(row.model_pricing)) continue;
    for (const rule of row.model_pricing) {
      if (!Array.isArray(rule?.models) || rule.platform !== row.platform || rule.billing_mode !== "token" ||
          rule.intervals?.length || rule.time_pricing || !Number.isFinite(rule.cache_read_price) || rule.cache_read_price<0) continue;
      for (const model of rule.models) prices.set(JSON.stringify([Number(row.id),model]),rule.cache_read_price);
    }
  }
  return prices;
}

export function cacheAdjustment(mix: CacheMix[], prices: Map<string,number> | null, unit: number | undefined) {
  if (mix.length && (!prices || !unit)) return null;
  let adjustment = 0;
  for (const entry of mix) {
    const price = prices?.get(JSON.stringify([entry.groupId,entry.model]));
    if (price !== undefined) adjustment += (price * entry.weightedTokens - entry.chargedUnits) * unit!;
  }
  return adjustment;
}

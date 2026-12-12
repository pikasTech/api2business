import {DateTime} from "luxon";
import {supplierIdentity} from "../../../../src/account-procurement-advice";

type Row=Record<string,any>;
const cents=(value:number)=>Math.ceil(value*100)/100;

export function reserves(costs:Row,retired:string[],reviews:Row[]) {
  const wallets=costs.wallets?.wallets??costs.wallets;
  const rows:Row[]=wallets?.records??wallets;
  if(!Array.isArray(rows)) throw new Error("未取得钱包明细");
  const excluded=new Set(retired.map(supplierIdentity).filter(Boolean));
  const {start,end}=costs.window??{};
  const zone=costs.timeZone;
  const from=DateTime.fromISO(start,{zone}),to=DateTime.fromISO(end,{zone});
  if(!from.isValid||!to.isValid||from>=to) throw new Error("钱包成本窗口无效");
  const advice:Row[]=[];
  const issues:string[]=[];
  for(const [index,w] of rows.entries()) {
    if(typeof w?.walletKey!=="string" || !w.walletKey.trim()) {
      issues.push(`wallets[${index}]: walletKey 缺失`);
      continue;
    }
    const supplier=supplierIdentity(w.walletKey);
    if(supplier && excluded.has(supplier)) continue;
    const daily:Row[]=Array.isArray(w.daily)?w.daily.filter((d:Row)=>Number.isFinite(d?.knownCostCny)):[];
    const invalidDaily=w.daily!=null && (!Array.isArray(w.daily)||daily.length!==w.daily.length);
    if(invalidDaily) issues.push(`wallets[${index}]: daily 成本明细无效`);
    const peaks=daily.filter(d=>{
      const day=DateTime.fromISO(d.day,{zone});
      return d.complete && day>=from && day.plus({days:1})<=to;
    });
    const average=daily.reduce((sum,d)=>sum+d.knownCostCny,0)/to.diff(from,"days").days;
    const recent=w.recent24Hours;
    const measured=Number.isFinite(recent?.knownCostCny) && (recent.complete || recent.knownRecords>0)
      ?recent.knownCostCny:null;
    const peak=Math.max(0,...peaks.map(d=>d.knownCostCny));
    const forecast=Math.max(average,measured??0,peak);
    const basis=forecast<=0?null:forecast===measured?"recent24Hours":forecast===peak?"completeDayPeak":"windowAverage";
    const budget=forecast>0?cents(forecast*1.25):null;
    const reliable=w.freshness==="fresh" && !w.conflictingBalances && Number.isFinite(w.remainingCny);
    const gap=budget!==null && reliable?cents(Math.max(0,forecast*1.25-w.remainingCny)):null;
    const facts={walletKey:w.walletKey,platforms:w.platforms,sourceAt:w.sourceAt,freshness:w.freshness,conflict:w.conflictingBalances,
      remainingCny:w.remainingCny,recent24HoursCny:measured,recentMissing:recent?.missingRecords,
      basis,partial:invalidDaily||!recent?.complete||daily.some(d=>!d.complete),forecastCny:forecast||null,budgetCny:budget,
      gapCny:gap,provisionalReserveCny:reliable?null:budget,
      walletSchedulable:Array.isArray(w.accounts)?w.accounts.some((a:Row)=>a?.schedulable===true && a.status==="active"):null};
    for(const review of reviews) if(Array.isArray(w.accountIds) && w.accountIds.includes(review.accountId)) Object.assign(review,facts);
    if((gap??0)>0 || (!reliable && budget!==null)) advice.push(facts);
  }
  advice.sort((a,b)=>(b.gapCny??b.budgetCny)-(a.gapCny??a.budgetCny));
  return {capturedAt:costs.capturedAt,window:costs.window,walletCount:rows.length,
    issues,omittedWallets:wallets.omitted??0,advice};
}

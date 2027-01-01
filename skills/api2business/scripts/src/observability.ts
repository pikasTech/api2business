import { readFileSync,writeFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import type { AdminHttpClient } from '../../../../src/admin-http-client';
import { parseObservabilityConfig } from '../../../../src/observability-config';

type Row=Record<string,any>;
export function configureObservability(configPath:string,file:string,confirm:boolean) {
  const input=JSON.parse(readFileSync(file,'utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('settings must be a non-null object');
  const document=parseDocument(readFileSync(configPath,'utf8'));
  const previousSettings=document.toJS().observability ?? {};
  const settings=parseObservabilityConfig({...previousSettings,...input})!;
  if (input.httpIdleTimeoutSeconds !== undefined) {
    if (!Number.isInteger(input.httpIdleTimeoutSeconds) || input.httpIdleTimeoutSeconds<1 || input.httpIdleTimeoutSeconds>255) throw new Error('httpIdleTimeoutSeconds must be 1..255');
    document.setIn(['runtime','httpIdleTimeoutSeconds'],input.httpIdleTimeoutSeconds);
  }
  document.set('observability',settings);
  const root=document.toJS();
  const baseline=root.webProbe?.smokeProfiles?.[root.webProbe?.defaultSmokeProfile];
  if (baseline && !root.webProbe?.smokeProfiles?.observability) document.setIn(['webProbe','smokeProfiles','observability'],{
    ...baseline,path:'/observability',readySelector:'#observability-state[data-ready="true"]',settleMs:2000,
    screenshotName:'api2business-observability-desktop.png',mobileScreenshotName:'api2business-observability-mobile.png',
  });
  if (confirm) writeFileSync(configPath,String(document));
  const changes=Object.entries(settings).filter(([key,value])=>previousSettings[key]!==value)
    .map(([field,after])=>({field,before:previousSettings[field] ?? null,after}));
  return {ok:true,applied:confirm,settings,changes,restartRequired:confirm,valuesPrinted:false};
}
export function compactObservation(report:Row,full:boolean):Row {
  const rows=(items:unknown):Row[]=>Array.isArray(items)?items:Array.isArray((items as Row)?.records)?(items as Row).records:Array.isArray((items as Row)?.wallets)?(items as Row).wallets:[];
  const bounded=(items:unknown)=>{
    const source=items as Row;
    const values=rows(items);
    const records=full?values:values.slice(0,10);
    const count=(n:unknown)=>typeof n==="number" && Number.isSafeInteger(n) && n>=0?n:0;
    const total=Math.max(count(source?.total),values.length+count(source?.omitted));
    return {records,total,omitted:total-records.length};
  };
  const walletContainer=report.wallets?.wallets ?? report.wallets;
  const wallets=bounded(walletContainer);
  const costAccounts=bounded(report.cost?.accounts);
  const normalized={...report,walletRecords:wallets.records,walletSummary:{total:wallets.total,omitted:wallets.omitted},
    cost:report.cost?{...report.cost,accountRecords:costAccounts.records,accountSummary:{total:costAccounts.total,omitted:costAccounts.omitted}}:undefined};
  if (full) return normalized;
  const compactWallets={records:wallets.records,total:wallets.total,omitted:wallets.omitted};
  return {...normalized,wallets:report.wallets?.wallets?{...report.wallets,wallets:compactWallets}:report.wallets?compactWallets:undefined,
    cost:normalized.cost?{...normalized.cost,accounts:{records:costAccounts.records,total:costAccounts.total,omitted:costAccounts.omitted}}:undefined};
}
export async function checkObservability(client:AdminHttpClient,rounds:number) {
  if (!Number.isInteger(rounds)||rounds<1||rounds>10) throw new Error('--rounds must be 1..10');
  const samples:Row[]=[];
  for (let round=1;round<=rounds;round++) {
    for (const [endpoint,read] of [
      ['broker',()=>client.readStatus()],['quota',()=>client.upstreamQuotaSummary()],['recharge',()=>client.upstreamRechargeCandidates()],
    ] as const) {
      const observedAt=new Date().toISOString(),started=performance.now();
      try {
        const result=await read() as Row;
        samples.push({round,endpoint,observedAt,ok:result.ok===true,elapsedMs:Math.round(performance.now()-started),
          source:result.readExecutor ?? result.cache ?? {capturedAt:result.capturedAt ?? result.queryCompletedAt ?? null},
          error:result.ok===true?null:String(result.error??'unsuccessful_response')});
      } catch(error) {
        samples.push({round,endpoint,observedAt,ok:false,elapsedMs:Math.round(performance.now()-started),error:error instanceof Error?error.message:String(error)});
      }
    }
  }
  return {ok:samples.every(s=>s.ok),rounds,samples,valuesPrinted:false};
}

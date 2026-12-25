import type { Sub2ApiReadClient } from "./sub2api-read-executor";

// Only return fixed classifications from native history. A monitor is not a
// gateway request ID, and its free-text message may contain upstream data.
export const channelHistorySql = `
SELECT m.id::int AS id,m.name,m.primary_model AS model,m.api_mode AS protocol,
  m.interval_seconds AS cadence,m.jitter_seconds AS jitter,
  GREATEST($1::timestamptz,m.created_at) AS since,
  COALESCE(jsonb_agg(jsonb_build_object('at',h.checked_at,'status',h.status,
    'reason',CASE
      WHEN h.message ~* '^upstream HTTP [1-5][0-9]{2}:' THEN substring(h.message from '[1-5][0-9]{2}')
      WHEN h.message ~* 'timeout|timed out|deadline exceeded' THEN 'timeout'
      ELSE 'other' END) ORDER BY h.checked_at,h.id)
    FILTER (WHERE h.id IS NOT NULL),'[]'::jsonb) AS samples
FROM channel_monitors m LEFT JOIN channel_monitor_histories h
  ON h.monitor_id=m.id AND h.model=m.primary_model
  AND h.checked_at >= $1::timestamptz AND h.checked_at < $2::timestamptz
WHERE m.enabled AND m.check_mode IN ('probe','quota_probe') AND m.created_at < $2::timestamptz
GROUP BY m.id ORDER BY m.id`;

type Monitor = {
  id:number; name:string; model:string; protocol:string; cadence:number; jitter:number;
  since:Date|string; samples:{at:string;status:string;reason:string}[];
};

export function summarizeChannel({samples,since,...monitor}:Monitor,end:string) {
  let red=0,degraded=0,currentRed=0,longestRed=0,unknown=0;
  let previous=new Date(since).getTime(),maxGapMs=0;
  const reasons:Record<string,number>={};
  for (const sample of samples) {
    const at=Date.parse(sample.at);
    maxGapMs=Math.max(maxGapMs,at-previous);
    previous=at;
    if (sample.status==="failed" || sample.status==="error") {
      red++;
      longestRed=Math.max(longestRed,++currentRed);
      reasons[sample.reason]=(reasons[sample.reason]??0)+1;
    } else {
      currentRed=0;
      if (sample.status==="degraded") degraded++;
      else if (sample.status!=="operational") unknown++;
    }
  }
  maxGapMs=Math.max(maxGapMs,Date.parse(end)-previous);
  // A whole missing interval, including jitter on both sides. Do not infer
  // an exact count from wall clock time or treat a partial window as green.
  const gap=!samples.length || unknown>0 || !Number.isFinite(maxGapMs)
    || maxGapMs>=2000*(monitor.cadence+monitor.jitter);
  return {...monitor,checks:samples.length,red,degraded,longestRed,currentRed,reasons,
    lastAt:samples.at(-1)?.at??null,maxGapSeconds:Math.round(maxGapMs/1000),gap};
}

export async function channelHealth(reads:Pick<Sub2ApiReadClient,"query">,window:{start:string;end:string}) {
  try {
    const result=await reads.query<Monitor>({
      key:`observability.channels:${window.start}:${window.end}`,kind:"observability.channels",
      sql:channelHistorySql,parameters:[window.start,window.end],priority:"manual",cacheMode:"bypass-cache",
    });
    const channels=result.rows.map(m=>summarizeChannel(m,window.end));
    const alertIds=channels.filter(m=>m.red || m.degraded).map(m=>m.id);
    const gapIds=channels.filter(m=>m.gap).map(m=>m.id);
    return {status:channels.length?"available":"empty",complete:channels.length>0 && !gapIds.length,
      observedAt:result.queryCompletedAt,queryDurationMs:result.queryDurationMs,queueDurationMs:result.queueDurationMs,
      alertIds,gapIds,channels};
  } catch (error) {
    const code=(error as {errno?:unknown})?.errno;
    const sqlState=typeof code==="string" && /^[0-9A-Z]{5}$/.test(code)?code:null;
    console.error(JSON.stringify({component:"observability.channels",error:"channel_history_query_failed",sqlState}));
    return {status:"unavailable",complete:false,error:"channel_history_query_failed",sqlState,channels:null};
  }
}

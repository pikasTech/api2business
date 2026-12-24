// The gallery explicitly retries 400: identical hourly prompts can fail on a single upstream.
const transient=new Set(["http_400","http_408","http_409","http_429","transport","timeout",
  "stream_timeout","stream_failed","stream_incomplete","stream_disconnected","sse_idle_timeout",
  "missing_terminal","missing_response_body","invalid_stream","invalid_terminal"]);

export function retryDelay(status:string,delay:number|undefined,headers?:Headers) {
  if(delay===undefined || !(transient.has(status) || /^http_5\d\d$/.test(status))) return;
  if(headers?.get("x-should-retry")==="false") return;
  const after=headers?.get("retry-after")?.trim();
  if(!after) return delay;
  const ms=/^\d+$/.test(after)?Number(after)*1000:Date.parse(after)-Date.now();
  return Number.isNaN(ms)?delay:Math.max(delay,ms);
}

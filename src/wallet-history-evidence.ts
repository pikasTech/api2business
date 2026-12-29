// Confirmed provider-day differences belong to the wallet as a whole. A daily
// aggregate cannot tell us which minute a request ran or who initiated it.
export type HistoryEvidence = {
  from:string; at:string; requests:number; debit:number; expected:number;
  requestDifference:number; tokenDifference:number; amountUsd:number;
  accountCreatedAt:string; inputDifference?:number; outputDifference?:number;
};

type Observation = {at:string;balance:number};
type Usage = {accountId:number;requests:number;expected:number|null};
export type HistoricalMatch = HistoryEvidence & {accountId:number;beforeImport:boolean};

export function matchedHistory(
  points:Observation[], events:(HistoryEvidence & {accountId:number})[],
  bucket:(i:number)=>Usage[] | undefined,
) {
  const matches:HistoricalMatch[]=[];
  for (const e of events) {
    const start=points.findIndex(p=>p.at===e.from);
    const end=points.findIndex(p=>p.at===e.at);
    if (start<0 || end<=start) continue;
    const beforeImport=e.at<=e.accountCreatedAt;
    let valid=true, requests=0, expected=0, own=0;
    for (let i=start+1;i<=end;i++) {
      if (points[i].balance>points[i-1].balance) valid=false;
      for (const c of bucket(i) ?? []) {
        if (c.expected===null) valid=false;
        if (c.accountId===e.accountId) own+=c.requests;
        requests+=c.requests;
        expected+=c.expected ?? 0;
      }
    }
    // Equal request counts can still hide a difference in billed tokens.
    // A sibling's traffic alone cannot support that attribution.
    if (e.requestDifference===0 && own===0) continue;
    const debit=points[start].balance-points[end].balance;
    if (valid && requests===e.requests && Math.abs(debit-e.debit)<1e-9 &&
        Math.abs(expected-e.expected)<1e-9 && (beforeImport ? own===0 : own+e.requestDifference>=0)) {
      matches.push({...e,beforeImport});
    }
  }
  return matches;
}

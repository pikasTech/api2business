import { expect,test } from "bun:test";
import { quotaDashboard } from "./quota-dashboard";

const now = Date.parse("2026-12-19T00:15:00+08:00");
const point = (minutes:number, groupName:string, n=1) => ({
  sampledAt:new Date(now - minutes*60000).toISOString(), groupName, apiAmountUsd:n, requestCount:1,
});
test("quota view uses a single time boundary and keeps on-the-hour, midnight, group and pricing semantics",()=>{
  const accounts=[{id:7},{id:8}];
  const rows=[
    {accountId:7,status:"active",schedulable:true,usageBuckets:[]},
    {accountId:7,status:"active",schedulable:true,usageBuckets:[
      point(1441,"A",500),point(1440,"A"),point(61,"A"),point(60,"A"),point(16,"A"),point(15,"A"),
      point(0,"B",2),point(-1,"B",200),point(0,"A",0),{...point(0,"B"),apiAmountUsd:null},
    ]},
    {accountId:8,status:"inactive",schedulable:false,usageBuckets:[]},
  ];
  const before=JSON.stringify(rows);
  const output=quotaDashboard({accounts,rows},now);
  expect(JSON.stringify(rows)).toBe(before);
  expect(output.rows).toHaveLength(2);
  expect(output.rows[1]).toMatchObject({accountId:8,schedulable:false,usageByRange:{today:[],"1h":[],"24h":[]}});
  const byGroup=(apiAmountUsd:number)=>[
    {groupName:"A",apiAmountUsd,requestCount:apiAmountUsd+1},{groupName:"B",apiAmountUsd:2,requestCount:1},
  ];
  expect(output.rows[0]!.usageByRange).toEqual({today:byGroup(1),"1h":byGroup(3),"24h":byGroup(5)});
  expect(()=>quotaDashboard({accounts})).toThrow("缺少账号或用量");
});

test("quota dashboard agrees with original time bucket filtering across a Beijing day boundary",()=>{
  for (let h=0;h<=24;h++) {
    const asOf=now+h*3600000;
    const points=Array.from({length:601},(_,i)=>point(i*5-1440, ["A","B",""][i%3]!,i/31));
    const {usageByRange}=quotaDashboard({accounts:[{id:1}],rows:[{accountId:1,usageBuckets:points}]},asOf).rows[0]!;
    const day = new Date(asOf+8*3600000);
    const midnight=Date.UTC(day.getUTCFullYear(),day.getUTCMonth(),day.getUTCDate())-8*3600000;
    for(const range of ["1h","24h","today"] as const) {
      const start = range === "today" ? midnight : asOf-(range==="1h"?1:24)*3600000;
      const old=points.filter(p=>Date.parse(p.sampledAt)>=start && Date.parse(p.sampledAt)<=asOf);
      for(const group of ["A","B",""]) {
        const used=old.filter(p=>p.groupName===group);
        const row=usageByRange[range].find(p=>p.groupName===group);
        expect(row?.apiAmountUsd ?? 0).toBe(used.reduce((n,p)=>n+p.apiAmountUsd,0));
        expect(row?.requestCount ?? 0).toBe(used.length);
      }
    }
  }
});

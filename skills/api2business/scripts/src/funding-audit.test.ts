import {expect,test} from "bun:test";
import {SQL} from "bun";
import {auditFunding,fundingAuditSql} from "./funding-audit";
import {fundingParameter} from "../../../../src/wechat-revenue";
import {parseArgs} from "./cli";
import {operationHelp} from "./operation-help";
import type {Sub2ApiReadRequest} from "../../../../src/sub2api-read-executor";

const config={timezone:"Asia/Shanghai",balanceUnitCny:0.25};
const window={start:"2026-03-01",end:"2026-03-02",includeRecords:false,affectedOnly:false,file:null};
test("action help and parsing distinguish check, ledger projection and unsupported options",()=>{
  const args=["--config","example.yaml","observability"];
  expect(operationHelp(["observability","funding","--help"])?.usage).toContain("--affected-only");
  expect(operationHelp(["observability","margin","--help"])?.usage).toContain("--check");
  expect(()=>parseArgs(["--config","example.yaml","profit","daily","--days","7"])).toThrow("--days");
  expect(parseArgs([...args,"margin","--check"]).check).toBeTrue();
  expect(parseArgs([...args,"funding","--affected-only"]).affectedOnly).toBeTrue();
  expect(()=>parseArgs([...args,"funding","--affected-only","--include-records"])).toThrow("--affected-only");
  for (const flag of ["--confirm","--check","--days"]) expect(()=>parseArgs([...args,"funding",flag])).toThrow(flag);
});

test("funding summary uses one broker read and never prints unrequested entries",async()=>{
  let calls=0;
  const row={adjustments:2,estimated:1,matched:1,mismatches:0,missing:0,free_units:"0",net_units:"840",known_cny:"200",records:["PRIVATE"]};
  const client={sub2ApiRead:async(request:Sub2ApiReadRequest)=>{
    calls++;
    expect(request.cacheMode).toBe("bypass-cache");
    expect(request.parameters.slice(0,2)).toEqual(["2026-02-28T16:00:00.000Z","2026-03-01T16:00:00.000Z"]);
    return {rows:[row]};
  }} as never;
  const result=await auditFunding(client,config,window);
  expect(result).toMatchObject({ok:true,revenueCny:200,estimated:1});
  expect(JSON.stringify(result)).not.toContain("PRIVATE");
  expect(calls).toBe(1);
  row.mismatches=1;
  row.missing=1;
  expect(await auditFunding(client,config,{...window,affectedOnly:true})).toMatchObject({
    ok:false,missing:1,mismatches:1,revenueCny:null,knownCny:200,records:["PRIVATE"]});
  await expect(auditFunding(client,config,{...window,start:null})).rejects.toThrow("--start");
  await expect(auditFunding(client,config,{...window,end:window.start})).rejects.toThrow("--end");
  expect(calls).toBe(2);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("funding audit preserves signed amounts and detects binding errors without revealing notes",async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE users(id bigint,role text,email text);
      CREATE TEMP TABLE redeem_codes(id bigint,used_by bigint,status text,type text,used_at timestamptz,code text,value numeric,notes text);
      CREATE TEMP TABLE payment_orders(user_id bigint,status text,recharge_code text);
      INSERT INTO users VALUES (2,'user','private@example.org');
      INSERT INTO payment_orders VALUES (2,'COMPLETED','paid');
      INSERT INTO redeem_codes VALUES
        (1,2,'used','admin_balance','2026-03-01','a',440,'private'),
        (2,2,'used','admin_balance','2026-03-01','b',900,null),
        (3,2,'used','admin_balance','2026-03-01','c',-40,null),
        (4,2,'used','admin_balance','2026-03-01','d',20,'补偿'),
        (5,2,'used','admin_balance','2026-03-01','paid',50,null),
        (6,2,'used','admin_balance','2026-03-02','end',10,null);
    `);
    const params=["2026-03-01","2026-03-02",fundingParameter({
      entries:[{id:1,userId:2,units:440,cny:100},{id:3,userId:3,units:-40,cny:-7}],
      recurring:[{afterId:1,userId:2,units:900,cny:200}]},0.25)];
    const [row]=await db.unsafe(fundingAuditSql(true,true),params);
    expect(row).toMatchObject({adjustments:4,estimated:2,mismatches:1,matched:1,missing:0});
    expect(Number(row.known_cny)).toBe(290);
    expect(Number(row.free_units)).toBe(20);
    expect(row.records).toMatchObject([{id:2,cny:200,estimated:true},{id:3,cny:-10,bindingMismatch:true}]);
    expect(JSON.stringify(row)).not.toContain("private");
    const [summary]=await db.unsafe(fundingAuditSql(false,false),params);
    expect(summary).not.toHaveProperty("records");
  } finally {await db.close();}
});

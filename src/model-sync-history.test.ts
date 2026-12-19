import { expect,test } from "bun:test";
import { OperationsStore } from "./operations-store";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("one paged model sync read retains native account values, order and empty rounds", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false,true]) {
    const store=new OperationsStore(url,undefined,prepare);
    const scope=crypto.randomUUID();
    try {
      await store.migrate();
      const create=(hour:number,ids:number[],name=scope) => store.createModelSyncRound({
        operationId:crypto.randomUUID(),scope:name,platform:"openai",triggerType:"automatic",
        startedAt:new Date(Date.UTC(2026,1,1,hour)).toISOString(),batchSize:10,
        accountIds:ids.map(id=>({id,name:"test-" + id})),cursorBefore:null,
      });
      const first=await create(1,[2]);
      const empty=await create(2,[]);
      const many=await create(3,[44,7,31]);
      await create(4,[8],crypto.randomUUID());
      await store["sql"]`UPDATE api2business_upstream_model_sync_accounts
        SET status='failed', error_summary='fixture', changed_model_count=5, started_at=now(),completed_at=now()
        WHERE round_id=${many} AND account_id=7`;
      const page=await store.modelSyncHistoryPage(2,0,scope);
      expect(page.map(row=>row.id)).toEqual([many,empty]);
      expect(page[0]?.total_count).toBe(3);
      expect(page[1]?.accounts).toEqual([]);
      const expected=await store["sql"]`SELECT account_id,account_name,status,model_count_before,model_count_after,
        changed_model_count,error_summary,started_at,completed_at FROM api2business_upstream_model_sync_accounts
        WHERE round_id=${many} ORDER BY id ASC`;
      expect(page[0]?.accounts).toEqual(Array.from(expected));
      expect(page[0]?.accounts.map(a=>String(a.account_id))).toEqual(["44","7","31"]);
      expect(page[0]?.status).toBe("running");
      expect(page[0]?.account_id).toBeUndefined();
      expect((await store.modelSyncHistoryPage(2,2,scope)).map(r=>r.id)).toEqual([first]);
      expect(await store.modelSyncHistoryPage(2,4,scope)).toEqual([]);
    } finally {await store.close()}
  }
},30000);

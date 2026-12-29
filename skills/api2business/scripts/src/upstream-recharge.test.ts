import {expect,test} from "bun:test";
import {verifyRechargeWorkflow} from "./upstream-recharge";

test("recharge status verifies the intended hold and detects an unexpected restart",async()=>{
  const account={id:1,type:"apikey",status:"active",schedulable:false,baseUrl:"https://wallet.test",rechargeCny:8,rechargeCount:1};
  const sibling={...account,id:2,schedulable:true};
  const result={account,accounting:{accountId:1,mutation:true,operationId:"op",entryId:"e",amountCny:8},
    walletAccountIds:[1,2],marginHeldAccountIds:[1]};
  const client={workflowStatus:async()=>({state:"completed",result}),upstreams:async()=>({accounts:[account,sibling]})};
  const verify=()=>verifyRechargeWorkflow(client,{workflowId:"w"});
  expect((await verify()).verificationStatus).toBe("verified");
  result.marginHeldAccountIds.push(2);
  expect((await verify()).verificationStatus).toBe("snapshot_mismatch");
  result.marginHeldAccountIds=[];
  expect((await verify()).verificationStatus).toBe("snapshot_mismatch");
});

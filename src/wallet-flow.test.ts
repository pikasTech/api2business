import {test,expect} from "bun:test";
import {walletFlows} from "./wallet-flow";

test("wallet movements retain debt and gross changes across recharges without counting repricing or repeated evidence", () => {
  const rows = [10,9,9,19,-1,10].map((remaining_usd,i)=>({
    at:new Date(2026,10,Math.min(i,4)+1), wallet_key:i%2?"https://a/v1":"https://a",
    remaining_usd, cny_per_usd:i<2?1:2,
  }));
  const [result] = walletFlows(rows,[],true);
  expect(result).toMatchObject({firstUsd:10,lastUsd:-1,increaseCny:20,decreaseCny:41,samples:5});
  expect(result!.changes).toHaveLength(3);
  expect(walletFlows(rows,["https://a/"],false)).toEqual([]);
  expect(walletFlows(rows.slice(0,1),[],false)[0]?.changes).toBeUndefined();
});

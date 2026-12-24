import {test, expect} from "bun:test";
import {Database} from "bun:sqlite";
import {copyFileSync,readFileSync,writeFileSync} from "node:fs";
import {loadConfig} from "./config";
import {withTestConfig} from "./config-test-fixture";
import {gallery,pelicanPath} from "./pelican";
import {inspectPelican} from "../skills/api2business/scripts/src/collect-pelican";
import {configurePelican} from "../skills/api2business/scripts/src/configure-pelican";

const cfg={groupId:42,groupName:"不降智",effort:"high",model:"model",timeoutMs:1000,keep:2,retryDelaysMs:[10,30]};
function fixture(file:string,root:string){
  copyFileSync("config/api2business.example.yaml",file);
  const input=root+"/input.yaml";
  writeFileSync(input,JSON.stringify(cfg));
  return input;
}

test("preview, apply and repeat report actual YAML writes",()=>withTestConfig((file,root)=>{
  const input=fixture(file,root);
  const original=readFileSync(file,"utf8");
  expect(configurePelican(file,input,false)).toMatchObject({changed:true,applied:false});
  expect(readFileSync(file,"utf8")).toBe(original);
  expect(configurePelican(file,input,true)).toMatchObject({changed:true,applied:true});
  expect(configurePelican(file,input,true)).toMatchObject({changed:false,applied:false});
  expect(loadConfig(file).pelican).toEqual(cfg);
  writeFileSync(input,"null");
  expect(configurePelican(file,input,true)).toMatchObject({enabled:false,applied:true});
  expect(loadConfig(file).pelican).toBeUndefined();
}));

test("inspect latest or past sample without inference or disclosure",()=>withTestConfig((file,root)=>{
  configurePelican(file,fixture(file,root),true);
  const config=loadConfig(file);
  const path=pelicanPath(config);
  gallery(path,cfg,async()=>{throw Error("unexpected bind");});
  using db=new Database(path);
  for(const [slot,status] of [[1,"ready"],[2,"invalid_svg"],[3,"http_400"]] as const){
    db.run("INSERT INTO samples VALUES(?,?,?)",[slot,cfg.groupId,JSON.stringify({slot,status})]);
  }
  db.run("INSERT INTO drawing_outputs VALUES(2,42,'private <svg><script/></svg>')");
  db.run("INSERT INTO drawing_outputs VALUES(1,42,'<svg><path/></svg>')");
  expect(inspectPelican(config)).toMatchObject({slot:3,lastReady:1,lastFailure:3,stored:false,rejection:"missing_output",retryDelaysMs:[10,30]});
  const result=inspectPelican(config,2);
  expect(result).toMatchObject({stored:true,recoverable:false,rejection:"invalid_svg"});
  expect(JSON.stringify(result)).not.toContain("private");
  expect(inspectPelican(config,1).recoverable).toBe(true);
  expect(()=>inspectPelican(config,4)).toThrow("sample not found");
  db.run("INSERT INTO samples VALUES(4,42,?)",[JSON.stringify({slot:4,status:"drawing",startedAt:1})]);
  expect(inspectPelican(config)).toMatchObject({slot:4,status:"interrupted",lastFailure:4});
}));

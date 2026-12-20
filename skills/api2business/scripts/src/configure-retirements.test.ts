import { expect,test } from "bun:test";
import { existsSync,readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../../../../src/config";
import { withTestConfig } from "../../../../src/config-test-fixture";
import { configureRetirements } from "./configure-retirements";

test("retirement preview, installation, hot replacement and clearing preserve original edge and YAML", () => {
  withTestConfig((path,dir)=>{
    const local = (file:string) => join(dir,file);
    const input = local("retire.json");
    const original = readFileSync("config/api2business.example.yaml","utf8");
    writeFileSync(path, original);
    const edgeConfig = local("nginx.yaml");
    writeFileSync(edgeConfig,JSON.stringify({kind:"platform-infra-nginx",targets:{NC01:{runtime:{luaDirectory:dir}}}}));
    const initial = {groupIds:[2,3],models:{"gpt-5.5":"gpt-6.3-astra"},edgeConfig};
    writeFileSync(input, JSON.stringify(initial));
    expect(()=>configureRetirements(path,input,true)).toThrow();
    expect(readFileSync(path,"utf8")).toBe(original);
    for (const [phase,hook] of [["body","capture-response-filter.lua"],["header","capture-backend.lua"]]) {
      writeFileSync(local("phase-"+phase+".lua"),`require("hot-loader").run("${hook}")\n`);
      writeFileSync(local(hook),"-- original "+phase+"\n");
    }
    expect(configureRetirements(path,input,false)).toMatchObject({applied:false,changed:true,edgeFilesChanged:4});
    expect(existsSync(local("retirement-hint.lua"))).toBeFalse();
    expect(readFileSync(path,"utf8")).toBe(original);
    expect(configureRetirements(path,input,true)).toMatchObject({applied:true,changed:true});
    expect(configureRetirements(path,input,true)).toMatchObject({applied:false,changed:false});
    expect(loadConfig(path).sub2api.gatewayServicePolicy?.subscriptionRetirements).toEqual(initial);
    expect(readFileSync(local("capture-backend.lua"),"utf8")).toContain("retirement-hint.lua");
    const rules = () => JSON.parse(readFileSync(local("retirement-hint.lua.json"),"utf8"));
    expect(rules()).toEqual(initial.models);
    const next = {groupIds:[2],models:{"gpt-5.5":"gpt-6.1-sol"}};
    writeFileSync(input,JSON.stringify(next));
    expect(configureRetirements(path,input,true).edgeFilesChanged).toBe(1);
    expect(rules()).toEqual(next.models);
    const saved = readFileSync(path,"utf8");
    writeFileSync(input,JSON.stringify({groupIds:[2],models:{"gpt-*":"gpt-6"}}));
    expect(()=>configureRetirements(path,input,true)).toThrow();
    expect(readFileSync(path,"utf8")).toBe(saved);
    expect(rules()).toEqual(next.models);
    writeFileSync(input,JSON.stringify({groupIds:[],models:{}}));
    expect(configureRetirements(path,input,true).edgeFilesChanged).toBe(3);
    expect(rules()).toEqual({});
    expect(readFileSync(local("capture-response-filter.lua"),"utf8")).toBe("-- original body\n");
    expect(readFileSync(local("capture-backend.lua"),"utf8")).toBe("-- original header\n");
  });
});

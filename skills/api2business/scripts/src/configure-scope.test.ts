import { test,expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { withTestConfig } from "../../../../src/config-test-fixture";
import { loadConfig } from "../../../../src/config";
import { addSchedulingScope } from "./configure-scope";

test("CommandCode scope preview, apply and repeat keep existing scopes and all other YAML unchanged", () => {
  const example = "config/api2business.example.yaml";
  const baseline = readFileSync(example,"utf8").replace(/^      commandcode:\n(?:        .*\n)+/mu,"");
  withTestConfig(file => {
    writeFileSync(file,baseline);
    expect(addSchedulingScope(file,example,"commandcode",false)).toMatchObject({applied:false,changed:true});
    expect(readFileSync(file,"utf8")).toBe(baseline);
    const before = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(addSchedulingScope(file,example,"commandcode",true).applied).toBe(true);
    const { commandcode,...others } = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(others).toEqual(before);
    expect(commandcode).toMatchObject({platform:"command_code",eligibleGroupIds:[193]});
    expect(addSchedulingScope(file,example,"commandcode",true).changed).toBe(false);
  });
});

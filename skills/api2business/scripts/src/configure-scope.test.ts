import { test,expect } from "bun:test";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../../../src/config";
import { addSchedulingScope } from "./configure-scope";

test("CommandCode scope preview, apply and repeat keep existing scopes and all other YAML unchanged", () => {
  const example = "config/api2business.example.yaml";
  const file = "config/"+randomUUID()+".yaml";
  const baseline = readFileSync(example,"utf8").replace(/^      commandcode:\n(?:        .*\n)+/mu,"");
  writeFileSync(file,baseline);
  try {
    expect(addSchedulingScope(file,example,"commandcode",false)).toMatchObject({applied:false,changed:true});
    expect(readFileSync(file,"utf8")).toBe(baseline);
    const before = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(addSchedulingScope(file,example,"commandcode",true).applied).toBe(true);
    const { commandcode,...others } = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(others).toEqual(before);
    expect(commandcode).toMatchObject({platform:"command_code",eligibleGroupIds:[193]});
    expect(addSchedulingScope(file,example,"commandcode",true).changed).toBe(false);
  } finally { unlinkSync(file); }
});

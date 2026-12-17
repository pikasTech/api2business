import { test,expect } from "bun:test";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../../../src/config";
import { addSchedulingScope } from "./configure-scope";

test("UltraFast scope preview, apply and repeat keep existing scopes and all other YAML unchanged", () => {
  const example = "config/api2business.example.yaml";
  const file = "config/"+randomUUID()+".yaml";
  const baseline = readFileSync(example,"utf8").replace(/      ultrafast:\n[\s\S]*?(?=      commandcode:\n)/u,"");
  writeFileSync(file,baseline);
  try {
    expect(addSchedulingScope(file,example,"ultrafast",false)).toMatchObject({applied:false,changed:true});
    expect(readFileSync(file,"utf8")).toBe(baseline);
    const before = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(addSchedulingScope(file,example,"ultrafast",true).applied).toBe(true);
    const { ultrafast,...others } = loadConfig(file).operations.upstreamSchedulingV2!.scopes;
    expect(others).toEqual(before);
    expect(ultrafast).toMatchObject({platform:"openai",eligibleGroupIds:[727],idleProbeModels:["gpt-6.3-astra","gpt-6.2-sol"],
      priorityPlan:{eligibleGroupIds:[727]}, features:{idleProbe:true,scoreRead:true,priorityAutomation:true}});
    expect(addSchedulingScope(file,example,"ultrafast",true).changed).toBe(false);
  } finally { unlinkSync(file); }
});

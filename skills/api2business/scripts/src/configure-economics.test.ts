import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { configureEconomics } from "./configure-economics";

test("economics previews and validates a minimal edit before applying", () => {
  const dir = mkdtempSync(join(tmpdir(),"economics-"));
  const config = join("config",basename(dir)+".yaml");
  try {
    const file = join(dir,"input.json");
    const source = readFileSync("config/api2business.example.yaml","utf8").replace("  balanceUnitCny: 0.25\n","");
    writeFileSync(config,source);
    writeFileSync(file,'{"balanceUnitCny":0.25,"codexCostWeight":12}');
    expect(configureEconomics(config,file,false).applied).toBeFalse();
    expect(readFileSync(config,"utf8")).toBe(source);
    expect(configureEconomics(config,file,true).after).toEqual({balanceUnitCny:0.25,codexCostWeight:12});
    writeFileSync(file,JSON.stringify({accountCostCnyPerApiUsd:{"1557":0.7}}));
    expect(configureEconomics(config,file,true).after.accountCostCnyPerApiUsd).toEqual({"1557":0.7});
    expect(configureEconomics(config,file,false).changed).toBeFalse();
    const valid = readFileSync(config,"utf8");
    for (const bad of ['{"balanceUnitCny":0}','{"codexCostWeight":101}','{"bad":1}',
      '{"accountCostCnyPerApiUsd":{"-1":0.7}}','{"accountCostCnyPerApiUsd":{"1557":-1}}']) {
      writeFileSync(file,bad);
      expect(()=>configureEconomics(config,file,true)).toThrow();
      expect(readFileSync(config,"utf8")).toBe(valid);
    }
  } finally { rmSync(config,{force:true}); rmSync(dir,{recursive:true,force:true}); }
});

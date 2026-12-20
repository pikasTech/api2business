import { expect,test } from "bun:test";
import { checkRetirement } from "./retirement-check";

test("check retirement only after native convergence and verify both wire formats without inference input", async () => {
  const saved = globalThis.fetch;
  const binding = {accountId:7, groupId:91, apiKey:"test-only"};
  const base = "https://gateway.invalid/v1";
  const input = {
    ok:true,subscriptionRetirements:{groupIds:[91],models:{"gpt-5.5":"gpt-6.3-astra"}},
    groups:[{groupId:91,platform:"openai",changed:false,removedRetiredModels:[]}],
  };
  const run = () => checkRetirement(base,binding,"gpt-5.5",input,1000);
  const calls:string[] = [];
  let visible = true;
  let explained = true;
  try {
    globalThis.fetch = (async (url:string,options:RequestInit) => {
      expect(options.redirect).toBe("error");
      calls.push(url);
      if (url.endsWith("/models")) return Response.json({data:[{id:visible ? "gpt-5.5" : "gpt-6.3-astra"}]});
      expect(JSON.parse(String(options.body))).toEqual({model:"gpt-5.5",stream:false});
      return Response.json({error:{code:"model_not_found",type:"invalid_request_error",param:"model",
        message:explained?"gpt-5.5 已退役，请改用 gpt-6.3-astra":"not available"}},{status:404});
    }) as unknown as typeof fetch;
    input.groups[0]!.changed = true;
    await expect(run()).rejects.toThrow("no verified retirement");
    expect(calls).toHaveLength(0);
    input.groups[0]!.changed = false;
    await expect(run()).rejects.toThrow("still advertised");
    expect(calls).toHaveLength(1);
    visible = false;
    const result = await run();
    expect(result).toMatchObject({ok:true,replacementListed:true,retiredListed:false});
    expect(calls.slice(-2)).toEqual([base+"/responses",base+"/chat/completions"]);
    expect(JSON.stringify(result)).not.toContain(binding.apiKey);
    explained = false;
    expect((await run()).ok).toBeFalse();
  } finally { globalThis.fetch = saved; }
});

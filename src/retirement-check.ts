import { randomUUID } from "node:crypto";

type Row = Record<string,unknown>;
type Binding = {accountId:number; groupId:number; apiKey:string};

// Use a pre-existing, dedicated monitor binding only after the native policy has converged.
export async function checkRetirement(baseUrl: string, binding: Binding, model: string, preview: Row, timeoutMs: number) {
  const {accountId,groupId} = binding;
  const policy = preview.subscriptionRetirements as {groupIds:number[];models:Record<string,string>} | undefined;
  const group = (preview.groups as Row[] | undefined)?.find(item => item.groupId === groupId);
  const replacement = policy?.models?.[model.toLowerCase()];
  if (!preview.ok || !policy?.groupIds.includes(groupId) || typeof replacement !== "string"
      || group?.platform !== "openai" || group.changed !== false
      || !Array.isArray(group.removedRetiredModels) || group.removedRetiredModels.length) {
    throw new Error(`group ${groupId} has no verified retirement for ${model}, no test sent`);
  }
  const api = baseUrl.replace(/\/$/u,"");
  const signal = AbortSignal.timeout(timeoutMs);
  const headers = {authorization:`Bearer ${binding.apiKey}`,accept:"application/json"};
  const list = await fetch(api + "/models", {signal,headers,redirect:"error"});
  if (!list.ok) throw new Error(`model discovery returned HTTP ${list.status}`);
  const catalog = await list.json() as {data?:Array<{id:string}>};
  if (!Array.isArray(catalog.data)) throw new Error("model discovery did not return a list");
  const names = new Set(catalog.data.map(item => String(item.id).toLowerCase()));
  if (names.has(model.toLowerCase())) throw new Error("retired model is still advertised, no inference test sent");
  const checks = [];
  for (const endpoint of ["responses","chat/completions"]) {
    const requestId = "retirement-check-" + randomUUID();
    // Omit all inference input. A missing admission check should never turn this into a paid generation.
    const response = await fetch(api + "/" + endpoint, {method:"POST",signal,redirect:"error",
      headers:{...headers,"content-type":"application/json","x-client-request-id":requestId},
      body:JSON.stringify({model,stream:false})});
    const body = await response.text();
    let error: Row = {};
    try { error = (JSON.parse(body) as {error?:Row})?.error ?? {}; }
    catch { throw new Error(`${endpoint} returned non-JSON HTTP ${response.status} for ${requestId}`); }
    const explained = typeof error.message === "string" && error.message.includes("退役")
      && error.message.includes(model) && error.message.includes(replacement);
    const ok = response.status === 404 && error.code === "model_not_found" && error.type === "invalid_request_error"
      && error.param === "model" && explained;
    checks.push({endpoint,requestId,status:response.status,ok,modelNotFound:error.code==="model_not_found",explained});
    if (response.status !== 404) break;
  }
  return {ok:checks.every(check=>check.ok), accountId,groupId,model,replacement,retiredListed:false,
    replacementListed:names.has(replacement.toLowerCase()),checks,valuesPrinted:false};
}

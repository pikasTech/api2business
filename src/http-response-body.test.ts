import { expect,test } from "bun:test";
import { readResponseObject, RemoteResponseError, responseErrorDetail } from "./http-response-body";
import { errorResponse } from "./http";
import { Sub2ApiClient } from "./sub2api-client";
import { PublicRecoveryClient } from "./public-recovery-client";
import type { AppConfig } from "./config";

test("decode failure, invalid response shape and body I/O are separate and do not echo private content", async ()=>{
  for (const [response,reason] of [
    [new Response("<private>gateway</private>",{status:522}),"invalid JSON"],
    [new Response("null"),"expected JSON object"],[Response.json([]),"expected JSON object"],
    [Response.json("private"),"expected JSON object"],
    [new Response(new ReadableStream({start(controller){controller.error(new Error("private"));}})),"response read failed"],
  ] as const) {
    const error=await readResponseObject(response,"gateway").catch(error=>error);
    expect(error).toBeInstanceOf(RemoteResponseError);
    expect(error.message).toBe(`gateway returned HTTP ${response.status}: ${reason}`);
    expect(error.message).not.toContain("private");
  }
  expect(errorResponse(new RemoteResponseError(200,"invalid JSON","rates")).status).toBe(502);
});

test("structured errors keep their code, without including tokens, arbitrary fields or private addresses",()=>{
  expect(responseErrorDetail({error:{code:"unavailable",message:"bad scope",private:"private"}})).toBe("unavailable bad scope");
  expect(responseErrorDetail({code:"idle_probe_scope_unavailable",error:"disabled"})).toBe("idle_probe_scope_unavailable disabled");
  expect(responseErrorDetail({error:"token=private sk-private Bearer private someone@private.io"})).not.toContain("private");
  expect(responseErrorDetail({error:"s".repeat(900)}).length).toBeLessThanOrEqual(400);
});

test("integration clients retain upstream HTTP failures without printing query values, malformed bodies or credential material",async()=>{
  const original=globalThis.fetch;
  try {
    globalThis.fetch=Object.assign(async()=>new Response("private",{status:522}),{preconnect:original.preconnect});
    const client=new Sub2ApiClient({sub2api:{baseUrl:"https://example.test",requestTimeoutMs:1000}} as AppConfig,
      {email:"fixture@example.test",password:"unused"});
    await expect(client.request("/only?token=private",{},false)).rejects.toThrow(/^Sub2API GET \/only returned HTTP 522: invalid JSON$/);
    const recovery=new PublicRecoveryClient("https://example.test",1000);
    await expect(recovery.health("fixture")).rejects.toThrow(/returned HTTP 522: invalid JSON$/);
  } finally { globalThis.fetch=original; }
});

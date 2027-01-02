import { expect, test } from 'bun:test';
import { AdminHttpClient } from './admin-http-client';
import { loadConfig } from './config';
import { apiKeyTemplatePolicy } from './converted-api-key-policy';

test('history client distinguishes malformed response from round failure without echoing the response body', async () => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('private upstream contents', { status: 502 }) });
  const config = loadConfig(new URL('../config/api2business.example.yaml', import.meta.url).pathname);
  const previous = process.env.API2BUSINESS_TEST_HISTORY_TOKEN;
  process.env.API2BUSINESS_TEST_HISTORY_TOKEN = 'fixture';
  try {
    const client = new AdminHttpClient(config, { mode: 'http', baseUrl: server.url.href, adminToken: { envKey: 'API2BUSINESS_TEST_HISTORY_TOKEN' } });
    await expect(client.idleProbeHistory(1, 'codex')).rejects.toThrow(/^Api2Business API .* returned HTTP 502: invalid JSON$/);
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.API2BUSINESS_TEST_HISTORY_TOKEN;
    else process.env.API2BUSINESS_TEST_HISTORY_TOKEN = previous;
  }
});

test('template check compares broker readback with owning failover policy without mutation', async () => {
  const config = loadConfig(new URL('../config/api2business.example.yaml', import.meta.url).pathname);
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform.grok;
  const policy = apiKeyTemplatePolicy(config.operations.upstreamManagement.convertedApiKeyPolicy, 'grok', 'https://api.x.ai', rules);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (request) => {
    const body = await request.json() as Record<string, unknown>;
    expect(body.kind).toBe('upstream-template-check');
    return Response.json({ ok: true, rows: [{ id: 42, platform: 'grok', base_url: 'https://api.x.ai', pool_mode: true, temp_enabled: true, temp_rules: policy.rules }], databaseQueries: 1, queueDurationMs: 2, queryDurationMs: 3 });
  }});
  const previous = process.env.API2BUSINESS_TEST_TEMPLATE_TOKEN;
  process.env.API2BUSINESS_TEST_TEMPLATE_TOKEN = 'fixture';
  try {
    const client = new AdminHttpClient(config, { mode: 'http', baseUrl: server.url.href, adminToken: { envKey: 'API2BUSINESS_TEST_TEMPLATE_TOKEN' } });
    const result = await client.upstreamTemplateCheck([]);
    expect(result).toMatchObject({ ok: true, mutation: false, targetCount: 1, verifiedCount: 1, misalignedCount: 0, skippedCount: 0 });
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.API2BUSINESS_TEST_TEMPLATE_TOKEN;
    else process.env.API2BUSINESS_TEST_TEMPLATE_TOKEN = previous;
  }
});

test('template check treats an omitted pool mode as the runtime non-pool default', async () => {
  const config = loadConfig(new URL('../config/api2business.example.yaml', import.meta.url).pathname);
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform.openai;
  const policy = apiKeyTemplatePolicy(config.operations.upstreamManagement.convertedApiKeyPolicy, 'openai', 'https://api.example.test', rules);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (request) => {
    const body = await request.json() as Record<string, unknown>;
    expect(body.kind).toBe('upstream-template-check');
    expect(String(body.sql)).toContain("COALESCE((a.credentials->>'pool_mode')::boolean, false) AS pool_mode");
    return Response.json({ ok: true, rows: [{ id: 43, platform: 'openai', base_url: 'https://api.example.test', pool_mode: false, temp_enabled: true, temp_rules: policy.rules }] });
  }});
  const previous = process.env.API2BUSINESS_TEST_TEMPLATE_DEFAULT_TOKEN;
  process.env.API2BUSINESS_TEST_TEMPLATE_DEFAULT_TOKEN = 'fixture';
  try {
    const client = new AdminHttpClient(config, { mode: 'http', baseUrl: server.url.href, adminToken: { envKey: 'API2BUSINESS_TEST_TEMPLATE_DEFAULT_TOKEN' } });
    const result = await client.upstreamTemplateCheck([43]);
    expect(result).toMatchObject({ ok: true, mutation: false, targetCount: 1, verifiedCount: 1, misalignedCount: 0 });
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.API2BUSINESS_TEST_TEMPLATE_DEFAULT_TOKEN;
    else process.env.API2BUSINESS_TEST_TEMPLATE_DEFAULT_TOKEN = previous;
  }
});

test('template check reports the first bounded rule mismatch without exposing other account fields', async () => {
  const config = loadConfig(new URL('../config/api2business.example.yaml', import.meta.url).pathname);
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform.openai;
  let actualRules: unknown = [{ ...rules[0], description: 'runtime override' }, ...rules.slice(1)];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async () => Response.json({
    ok: true,
    rows: [{ id: 44, platform: 'openai', base_url: 'https://api.example.test', pool_mode: false, temp_enabled: true, temp_rules: actualRules }],
  }) });
  const previous = process.env.API2BUSINESS_TEST_TEMPLATE_DIFF_TOKEN;
  process.env.API2BUSINESS_TEST_TEMPLATE_DIFF_TOKEN = 'fixture';
  try {
    const client = new AdminHttpClient(config, { mode: 'http', baseUrl: server.url.href, adminToken: { envKey: 'API2BUSINESS_TEST_TEMPLATE_DIFF_TOKEN' } });
    const result = await client.upstreamTemplateCheck([44]);
    expect(result).toMatchObject({
      ok: false,
      misalignedCount: 1,
      misaligned: [{ accountId: 44, rulesAligned: false, ruleDifference: { index: 0, actual: { description: 'runtime override' } } }],
    });
    actualRules = "{invalid-private-data";
    const malformed = await client.upstreamTemplateCheck([44]);
    expect(malformed).toMatchObject({ ok: false, misaligned: [{ accountId: 44, reason: "invalid-template-json" }] });
    expect(JSON.stringify(malformed)).not.toContain("invalid-private-data");
    actualRules = {private: "not-an-array"};
    const invalidShape=await client.upstreamTemplateCheck([44]);
    expect(invalidShape).toMatchObject({ok:false,misaligned:[{accountId:44,reason:"invalid-template-shape"}]});
    expect(JSON.stringify(invalidShape)).not.toContain("not-an-array");
    actualRules = rules;
    expect(await client.upstreamTemplateCheck([44,45])).toMatchObject({
      ok:false,verified:[44],misaligned:[{accountId:45,reason:"runtime-account-missing-from-readback"}],
    });
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.API2BUSINESS_TEST_TEMPLATE_DIFF_TOKEN;
    else process.env.API2BUSINESS_TEST_TEMPLATE_DIFF_TOKEN = previous;
  }
});

test('template check ignores native runtime metadata outside the owning rule contract', async () => {
  const config = loadConfig(new URL('../config/api2business.example.yaml', import.meta.url).pathname);
  const rules = config.operations.upstreamManagement.failoverRulesByPlatform.openai;
  const actualRules = [{ ...rules[0], scope: 'model' }, ...rules.slice(1)];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async () => Response.json({
    ok: true,
    rows: [{ id: 45, platform: 'openai', base_url: 'https://api.example.test', pool_mode: false, temp_enabled: true, temp_rules: actualRules }],
  }) });
  const previous = process.env.API2BUSINESS_TEST_TEMPLATE_METADATA_TOKEN;
  process.env.API2BUSINESS_TEST_TEMPLATE_METADATA_TOKEN = 'fixture';
  try {
    const client = new AdminHttpClient(config, { mode: 'http', baseUrl: server.url.href, adminToken: { envKey: 'API2BUSINESS_TEST_TEMPLATE_METADATA_TOKEN' } });
    const result = await client.upstreamTemplateCheck([45]);
    expect(result).toMatchObject({ ok: true, verifiedCount: 1, misalignedCount: 0 });
  } finally {
    server.stop(true);
    if (previous === undefined) delete process.env.API2BUSINESS_TEST_TEMPLATE_METADATA_TOKEN;
    else process.env.API2BUSINESS_TEST_TEMPLATE_METADATA_TOKEN = previous;
  }
});

test("comparison detects an old API silently returning the daily report and preserves stage failures",async()=>{
  const start="2026-02-02T00:00:00.000Z",end="2026-02-02T00:30:00.000Z";
  const envKey="API2BUSINESS_TEST_PROBE_WINDOW_TOKEN";
  const previous=process.env[envKey];
  process.env[envKey]="fixture";
  const server=Bun.serve({port:0,hostname:"127.0.0.1",fetch(req){
    const params=new URL(req.url).searchParams;
    if (params.get("scope")==="old") return Response.json({ok:true,days:[],summary:{}});
    return Response.json({ok:false,scope:params.get("scope"),window:{start:params.get("start"),end:params.get("end")},
      errors:{rates:"timeout"}});
  }});
  try {
    const client=new AdminHttpClient(loadConfig("config/api2business.example.yaml"),
      {mode:"http",baseUrl:server.url.href,adminToken:{envKey}});
    await expect(client.compareProbeCosts(start,end,"old")).rejects.toThrow("窗口");
    expect(await client.compareProbeCosts(start,end,"codex")).toMatchObject({ok:false,errors:{rates:"timeout"}});
  } finally {
    server.stop(true);
    if (previous===undefined) delete process.env[envKey]; else process.env[envKey]=previous;
  }
});

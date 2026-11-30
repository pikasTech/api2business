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

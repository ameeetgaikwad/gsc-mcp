import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GscClient } from '../gsc/client.js';
import { registerTools, periodEndingDaysAgo } from '../gsc/tools.js';

async function toolsWith(enableWriteTools: boolean, calls: string[]) {
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method} ${url}`);
    return new Response('', { status: 200 });
  }) as typeof fetch;
  const server = new McpServer({ name: 't', version: '1' });
  registerTools(server, new GscClient(async () => 'tok', fakeFetch), { enableWriteTools });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('submit_sitemap exists only when write tools are enabled', async () => {
  const calls: string[] = [];
  const ro = await toolsWith(false, calls);
  assert.ok(!(await ro.listTools()).tools.some(t => t.name === 'submit_sitemap'));
  for (const t of (await ro.listTools()).tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} is read-only`);

  const rw = await toolsWith(true, calls);
  const tool = (await rw.listTools()).tools.find(t => t.name === 'submit_sitemap');
  assert.ok(tool);
  assert.equal(tool.annotations?.readOnlyHint, false);
  const r = await rw.callTool({ name: 'submit_sitemap', arguments: { siteUrl: 'sc-domain:nudgereply.com', sitemapUrl: 'https://nudgereply.com/sitemap.xml' } });
  assert.ok(!r.isError);
  assert.equal(calls.at(-1), 'PUT https://www.googleapis.com/webmasters/v3/sites/sc-domain%3Anudgereply.com/sitemaps/https%3A%2F%2Fnudgereply.com%2Fsitemap.xml');
});

test('period helper ends two days ago and spans N days', () => {
  const p = periodEndingDaysAgo(7, 2);
  const days = (Date.parse(p.endDate) - Date.parse(p.startDate)) / 86400000 + 1;
  assert.equal(days, 7);
});

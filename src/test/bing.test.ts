import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { BingClient, normalize } from '../bing/client.js';
import { registerBingTools, aggregateStats } from '../bing/tools.js';

const KEY = 'secret-bing-key-123';

type Call = { method?: string; url: string; body?: string };

async function bingTools(enableWriteTools: boolean, respond: (url: string) => Response, calls: Call[] = []) {
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method, url, body: init?.body as string | undefined });
    return respond(url);
  }) as typeof fetch;
  const server = new McpServer({ name: 't', version: '1' });
  registerBingTools(server, new BingClient(KEY, fakeFetch), { enableWriteTools });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'c', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const ok = (d: unknown) => new Response(JSON.stringify({ d }), { status: 200 });
const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as Array<{ text: string }>)[0]!.text;
const bingDate = (iso: string) => `/Date(${Date.parse(iso)}-0700)/`;

test('normalize parses .NET dates and drops __type', () => {
  const out = normalize({ __type: 'X:#Y', Date: '/Date(1316156400000-0700)/', Nested: [{ __type: 'Z', When: '/Date(0)/' }], Name: 'n' });
  assert.deepEqual(out, { Date: '2011-09-16T07:00:00.000Z', Nested: [{ When: '1970-01-01T00:00:00.000Z' }], Name: 'n' });
});

test('read-only tools call the JSON API with the key and unwrap results', async () => {
  const calls: Call[] = [];
  const client = await bingTools(false, () => ok([{ __type: 'Site', Url: 'https://example.com/', IsVerified: true }]), calls);
  const names = (await client.listTools()).tools.map(t => t.name);
  assert.ok(names.every(n => n.startsWith('bing_')));
  assert.ok(!names.includes('bing_submit_url') && !names.includes('bing_submit_sitemap'));
  for (const t of (await client.listTools()).tools) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} is read-only`);

  const r = await client.callTool({ name: 'bing_list_sites', arguments: {} });
  assert.ok(!r.isError);
  assert.deepEqual(JSON.parse(text(r)), { sites: [{ url: 'https://example.com/', verified: true }] });
  assert.equal(calls[0]!.method, 'GET');
  assert.equal(calls[0]!.url, `https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=${KEY}`);

  await client.callTool({ name: 'bing_url_info', arguments: { siteUrl: 'https://example.com/', url: 'https://example.com/a?b=1' } });
  assert.equal(
    calls.at(-1)!.url,
    `https://ssl.bing.com/webmaster/api.svc/json/GetUrlInfo?apikey=${KEY}&siteUrl=https%3A%2F%2Fexample.com%2F&url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1`
  );
});

test('bing_top_queries sums weekly rows inside the window and sorts by clicks', async () => {
  const recent = new Date(Date.now() - 3 * 86400000).toISOString();
  const older = new Date(Date.now() - 10 * 86400000).toISOString();
  const tooOld = new Date(Date.now() - 100 * 86400000).toISOString();
  const rows = [
    { Query: 'a', Date: bingDate(recent), Clicks: 1, Impressions: 10, AvgImpressionPosition: 2, AvgClickPosition: 2 },
    { Query: 'a', Date: bingDate(older), Clicks: 2, Impressions: 30, AvgImpressionPosition: 4, AvgClickPosition: 3 },
    { Query: 'b', Date: bingDate(recent), Clicks: 5, Impressions: 20, AvgImpressionPosition: 1, AvgClickPosition: 1 },
    { Query: 'c', Date: bingDate(tooOld), Clicks: 99, Impressions: 999, AvgImpressionPosition: 1, AvgClickPosition: 1 }
  ];
  const client = await bingTools(false, () => ok(rows));
  const r = await client.callTool({ name: 'bing_top_queries', arguments: { siteUrl: 'https://example.com/', days: 28 } });
  const out = JSON.parse(text(r));
  assert.deepEqual(out.totals, { clicks: 8, impressions: 60 });
  assert.equal(out.rows[0].query, 'b');
  assert.deepEqual(out.rows[1], { query: 'a', clicks: 3, impressions: 40, ctrPercent: 7.5, avgPosition: 3.5 });
  assert.equal(out.rows.length, 2);
});

test('aggregateStats names the key column', () => {
  const out = aggregateStats([{ Query: 'https://x/', Date: new Date().toISOString(), Clicks: 1, Impressions: 2, AvgImpressionPosition: 0, AvgClickPosition: 0 }], 7, 'page', 5);
  assert.equal(out.rows[0]!.page, 'https://x/');
  assert.equal(out.rows[0]!.avgPosition, null);
});

test('API errors become tool errors that never contain the key', async () => {
  const client = await bingTools(false, () => new Response(JSON.stringify({ ErrorCode: 3, Message: `InvalidApiKey ${KEY}` }), { status: 400 }));
  const r = await client.callTool({ name: 'bing_list_sites', arguments: {} });
  assert.ok(r.isError);
  assert.match(text(r), /Bing Webmaster API error \(400\): InvalidApiKey/);
  assert.ok(!text(r).includes(KEY));

  const failing = await bingTools(false, () => {
    throw new TypeError(`fetch failed for https://ssl.bing.com/webmaster/api.svc/json/GetUserSites?apikey=${KEY}`);
  });
  const r2 = await failing.callTool({ name: 'bing_list_sites', arguments: {} });
  assert.ok(r2.isError);
  assert.ok(!text(r2).includes(KEY));
});

test('write tools exist only when enabled and POST a JSON body', async () => {
  const calls: Call[] = [];
  const client = await bingTools(true, url => (url.includes('GetUrlSubmissionQuota') ? ok({ DailyQuota: 9, MonthlyQuota: 99 }) : ok(null)), calls);
  const tools = (await client.listTools()).tools;
  for (const name of ['bing_submit_url', 'bing_submit_sitemap']) {
    const t = tools.find(x => x.name === name);
    assert.ok(t, name);
    assert.equal(t.annotations?.readOnlyHint, false);
  }
  const r = await client.callTool({ name: 'bing_submit_url', arguments: { siteUrl: 'https://example.com/', url: 'https://example.com/new' } });
  assert.ok(!r.isError);
  const post = calls.find(c => c.method === 'POST')!;
  assert.equal(post.url, `https://ssl.bing.com/webmaster/api.svc/json/SubmitUrl?apikey=${KEY}`);
  assert.deepEqual(JSON.parse(post.body!), { siteUrl: 'https://example.com/', url: 'https://example.com/new' });
  assert.equal(JSON.parse(text(r)).dailyRemaining, 9);

  await client.callTool({ name: 'bing_submit_sitemap', arguments: { siteUrl: 'https://example.com/', sitemapUrl: 'https://example.com/sitemap.xml' } });
  const feed = calls.filter(c => c.method === 'POST').at(-1)!;
  assert.match(feed.url, /\/SubmitFeed\?/);
  assert.deepEqual(JSON.parse(feed.body!), { siteUrl: 'https://example.com/', feedUrl: 'https://example.com/sitemap.xml' });
});

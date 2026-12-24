import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BingApiError, type BingClient, type BingQueryStats } from './client.js';

const siteUrl = z
  .string()
  .max(2048)
  .refine(v => /^https?:\/\//.test(v), 'Use the site URL exactly as bing_list_sites returns it, e.g. "https://example.com/"')
  .describe('Bing Webmaster site, exactly as bing_list_sites returns it, e.g. "https://example.com/"');

const days = z.number().int().min(1).max(180).default(28).describe('Only include data from the last N days (default 28)');
const limit = z.number().int().min(1).max(1000).default(25);

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;
const cutoff = (n: number, now = Date.now()) => now - n * 86400000;
const inWindow = (date: string | undefined, n: number) => !date || Date.parse(date) >= cutoff(n);

/**
 * Bing returns one row per key per week. Sums clicks and impressions per key over the window,
 * with impression-weighted average position, sorted by clicks.
 */
export function aggregateStats(rows: BingQueryStats[], windowDays: number, keyName: string, top: number) {
  const map = new Map<string, { clicks: number; impressions: number; posWeight: number; posImpr: number }>();
  for (const r of rows) {
    if (!inWindow(r.Date, windowDays)) continue;
    const key = r.Query ?? '';
    const cur = map.get(key) ?? { clicks: 0, impressions: 0, posWeight: 0, posImpr: 0 };
    cur.clicks += r.Clicks ?? 0;
    cur.impressions += r.Impressions ?? 0;
    if (r.AvgImpressionPosition > 0 && r.Impressions > 0) {
      cur.posWeight += r.AvgImpressionPosition * r.Impressions;
      cur.posImpr += r.Impressions;
    }
    map.set(key, cur);
  }
  const all = [...map.entries()].map(([key, v]) => ({
    [keyName]: key,
    clicks: v.clicks,
    impressions: v.impressions,
    ctrPercent: v.impressions ? round((v.clicks / v.impressions) * 100, 2) : 0,
    avgPosition: v.posImpr ? round(v.posWeight / v.posImpr, 1) : null
  }));
  all.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
  return {
    totals: {
      clicks: all.reduce((s, r) => s + r.clicks, 0),
      impressions: all.reduce((s, r) => s + r.impressions, 0)
    },
    distinct: all.length,
    rows: all.slice(0, top)
  };
}

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] });

function toolError(err: unknown) {
  const message =
    err instanceof BingApiError
      ? err.message
      : err instanceof Error && err.name === 'TimeoutError'
        ? 'Bing Webmaster Tools did not answer in time'
        : 'The request to Bing Webmaster Tools failed';
  if (!(err instanceof BingApiError)) console.warn('[bing] error:', err instanceof Error ? err.name : 'unknown');
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

function wrap<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
    } catch (err) {
      return toolError(err);
    }
  };
}

const NOTE = 'Bing reports these stats in weekly buckets; dates are the start of each bucket.';

export function registerBingTools(server: McpServer, bing: BingClient, opts: { enableWriteTools: boolean }) {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  server.registerTool(
    'bing_list_sites',
    {
      title: 'List Bing Webmaster sites',
      description: 'Lists the sites in Bing Webmaster Tools for this account, and whether each is verified.',
      inputSchema: {},
      annotations: readOnly
    },
    wrap(async () => {
      const sites = (await bing.listSites()) ?? [];
      return { sites: sites.map(s => ({ url: s.Url, verified: s.IsVerified })) };
    })
  );

  for (const kind of ['query', 'page'] as const) {
    server.registerTool(
      kind === 'query' ? 'bing_top_queries' : 'bing_top_pages',
      {
        title: kind === 'query' ? 'Bing top search queries' : 'Bing top pages',
        description: `Top ${kind === 'query' ? 'search queries' : 'pages'} on Bing for a site over the last N days, summed from Bing's weekly data and sorted by clicks, with totals.`,
        inputSchema: { siteUrl, days, limit },
        annotations: readOnly
      },
      wrap(async a => {
        const rows = (await (kind === 'query' ? bing.queryStats(a.siteUrl) : bing.pageStats(a.siteUrl))) ?? [];
        return { days: a.days, note: NOTE, ...aggregateStats(rows, a.days, kind, a.limit) };
      })
    );
  }

  server.registerTool(
    'bing_query_pages',
    {
      title: 'Bing pages for a query',
      description: 'Pages on the site that Bing showed for one search query, over the last N days, sorted by clicks.',
      inputSchema: { siteUrl, query: z.string().min(1).max(500), days, limit },
      annotations: readOnly
    },
    wrap(async a => {
      const rows = (await bing.queryPageStats(a.siteUrl, a.query)) ?? [];
      return { query: a.query, days: a.days, note: NOTE, ...aggregateStats(rows, a.days, 'page', a.limit) };
    })
  );

  server.registerTool(
    'bing_page_queries',
    {
      title: 'Bing queries for a page',
      description: 'Search queries Bing showed one page for, over the last N days, sorted by clicks.',
      inputSchema: { siteUrl, page: z.string().url().max(2048).describe('Full page URL'), days, limit },
      annotations: readOnly
    },
    wrap(async a => {
      const rows = (await bing.pageQueryStats(a.siteUrl, a.page)) ?? [];
      return { page: a.page, days: a.days, note: NOTE, ...aggregateStats(rows, a.days, 'query', a.limit) };
    })
  );

  server.registerTool(
    'bing_traffic_stats',
    {
      title: 'Bing clicks and impressions over time',
      description: 'Daily Bing clicks and impressions for a site over the last N days, with totals.',
      inputSchema: { siteUrl, days },
      annotations: readOnly
    },
    wrap(async a => {
      const rows = ((await bing.rankAndTrafficStats(a.siteUrl)) ?? [])
        .filter(r => inWindow(r.Date, a.days))
        .map(r => ({ date: r.Date?.slice(0, 10), clicks: r.Clicks, impressions: r.Impressions }))
        .sort((x, y) => String(x.date).localeCompare(String(y.date)));
      return {
        days: a.days,
        totals: {
          clicks: rows.reduce((s, r) => s + (r.clicks ?? 0), 0),
          impressions: rows.reduce((s, r) => s + (r.impressions ?? 0), 0)
        },
        rows
      };
    })
  );

  server.registerTool(
    'bing_crawl_stats',
    {
      title: 'Bing crawl stats',
      description:
        'Daily Bing crawl stats for a site over the last N days: pages crawled, crawl errors, pages in index, HTTP status counts, robots.txt blocks.',
      inputSchema: { siteUrl, days },
      annotations: readOnly
    },
    wrap(async a => {
      const rows = ((await bing.crawlStats(a.siteUrl)) ?? []).filter(r => inWindow(r.Date as string | undefined, a.days));
      return { days: a.days, rows };
    })
  );

  server.registerTool(
    'bing_crawl_issues',
    {
      title: 'Bing crawl issues',
      description: 'URLs on the site where Bing found crawl issues, with HTTP code and issue flags.',
      inputSchema: { siteUrl, limit: z.number().int().min(1).max(1000).default(100) },
      annotations: readOnly
    },
    wrap(async a => {
      const rows = (await bing.crawlIssues(a.siteUrl)) ?? [];
      return { total: rows.length, issues: rows.slice(0, a.limit) };
    })
  );

  server.registerTool(
    'bing_url_info',
    {
      title: 'Bing URL info',
      description: "Bing's index details for one URL: HTTP status, discovery and last crawl dates, size, inbound anchor count.",
      inputSchema: { siteUrl, url: z.string().url().max(2048).describe('Full URL on the site') },
      annotations: readOnly
    },
    wrap(async a => bing.urlInfo(a.siteUrl, a.url))
  );

  server.registerTool(
    'bing_list_sitemaps',
    {
      title: 'List Bing sitemaps',
      description: 'Sitemaps and feeds submitted to Bing for a site, with status, URL count and last crawl.',
      inputSchema: { siteUrl },
      annotations: readOnly
    },
    wrap(async a => ({ sitemaps: (await bing.feeds(a.siteUrl)) ?? [] }))
  );

  server.registerTool(
    'bing_url_submission_quota',
    {
      title: 'Bing URL submission quota',
      description: 'How many URLs can still be submitted to Bing for this site today and this month.',
      inputSchema: { siteUrl },
      annotations: readOnly
    },
    wrap(async a => {
      const q = await bing.urlSubmissionQuota(a.siteUrl);
      return { dailyRemaining: q?.DailyQuota, monthlyRemaining: q?.MonthlyQuota };
    })
  );

  if (opts.enableWriteTools) {
    const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

    server.registerTool(
      'bing_submit_url',
      {
        title: 'Submit a URL to Bing (WRITE)',
        description:
          'WRITE ACTION: asks Bing to crawl a URL now. Uses the daily submission quota. Only call when the owner explicitly asks.',
        inputSchema: { siteUrl, url: z.string().url().max(2048).describe('Full URL on the site') },
        annotations: write
      },
      wrap(async a => {
        await bing.submitUrl(a.siteUrl, a.url);
        const q = await bing.urlSubmissionQuota(a.siteUrl).catch(() => null);
        return { submitted: a.url, siteUrl: a.siteUrl, dailyRemaining: q?.DailyQuota, monthlyRemaining: q?.MonthlyQuota };
      })
    );

    server.registerTool(
      'bing_submit_sitemap',
      {
        title: 'Submit a sitemap to Bing (WRITE)',
        description: 'WRITE ACTION: submits a sitemap or feed URL to Bing for a site. Only call when the owner explicitly asks.',
        inputSchema: { siteUrl, sitemapUrl: z.string().url().max(2048).describe('Full sitemap URL, e.g. https://example.com/sitemap.xml') },
        annotations: write
      },
      wrap(async a => {
        await bing.submitFeed(a.siteUrl, a.sitemapUrl);
        return { submitted: a.sitemapUrl, siteUrl: a.siteUrl };
      })
    );
  }
}

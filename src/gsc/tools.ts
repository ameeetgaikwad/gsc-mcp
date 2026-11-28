import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { GscApiError, type GscClient, type SearchAnalyticsRequest, type SearchAnalyticsRow } from './client.js';

const DIMENSIONS = ['query', 'page', 'country', 'device', 'date', 'searchAppearance'] as const;
const SEARCH_TYPES = ['web', 'image', 'video', 'news', 'discover', 'googleNews'] as const;
const OPERATORS = ['equals', 'notEquals', 'contains', 'notContains', 'includingRegex', 'excludingRegex'] as const;

const siteUrl = z
  .string()
  .max(2048)
  .refine(v => v.startsWith('sc-domain:') || /^https?:\/\//.test(v), 'Use a property like "sc-domain:example.com" or "https://example.com/"')
  .describe('Search Console property, exactly as list_sites returns it, e.g. "sc-domain:example.com" or "https://example.com/"');

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .describe('Date as YYYY-MM-DD (Pacific Time, as Search Console reports it)');

const days = z.number().int().min(1).max(480).default(28).describe('Number of days in the period (default 28)');
const filters = z
  .array(
    z.object({
      dimension: z.enum(['query', 'page', 'country', 'device', 'searchAppearance']),
      operator: z.enum(OPERATORS).default('contains'),
      expression: z.string().max(4096)
    })
  )
  .max(10)
  .optional()
  .describe('Filters, all combined with AND. Country uses 3-letter codes (e.g. "ind"), device is DESKTOP/MOBILE/TABLET.');

/** Search Console data lags about two days, so default periods end two days ago. */
export function isoDaysAgo(n: number, from = new Date()): string {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

export function periodEndingDaysAgo(lengthDays: number, endDaysAgo: number) {
  return { startDate: isoDaysAgo(endDaysAgo + lengthDays - 1), endDate: isoDaysAgo(endDaysAgo) };
}

function tidy(row: SearchAnalyticsRow, dims?: readonly string[]) {
  const out: Record<string, unknown> = {};
  if (dims && row.keys) dims.forEach((d, i) => (out[d] = row.keys?.[i]));
  out.clicks = row.clicks;
  out.impressions = row.impressions;
  out.ctrPercent = Math.round(row.ctr * 10000) / 100;
  out.position = Math.round(row.position * 10) / 10;
  return out;
}

const json = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value, null, 1) }] });

function toolError(err: unknown) {
  const message =
    err instanceof GscApiError
      ? err.message
      : err instanceof Error && err.name === 'TimeoutError'
        ? 'Search Console did not answer in time'
        : 'The request to Search Console failed';
  if (!(err instanceof GscApiError)) console.warn('[tool] error:', err instanceof Error ? err.name : 'unknown');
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

function filterGroups(f?: Array<{ dimension: string; operator: string; expression: string }>) {
  return f?.length ? [{ groupType: 'and' as const, filters: f }] : undefined;
}

async function totals(gsc: GscClient, site: string, range: { startDate: string; endDate: string }, type?: string) {
  const r = await gsc.searchAnalytics(site, { ...range, type });
  const row = r.rows?.[0] ?? { clicks: 0, impressions: 0, ctr: 0, position: 0 };
  return tidy(row);
}

export function registerTools(server: McpServer, gsc: GscClient, opts: { enableWriteTools: boolean }) {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

  server.registerTool(
    'list_sites',
    {
      title: 'List Search Console properties',
      description: 'Lists the Search Console properties (sites) this Google account can access, with permission level.',
      inputSchema: {},
      annotations: readOnly
    },
    wrap(async () => {
      const r = await gsc.listSites();
      return { sites: r.siteEntry ?? [] };
    })
  );

  server.registerTool(
    'search_analytics',
    {
      title: 'Query search performance',
      description:
        'Runs a Search Console search analytics query: clicks, impressions, CTR and average position, grouped by any dimensions, with filters. Data lags about 2 days.',
      inputSchema: {
        siteUrl,
        startDate: date,
        endDate: date,
        dimensions: z.array(z.enum(DIMENSIONS)).max(4).optional().describe('Group by these dimensions, e.g. ["query"] or ["page","device"]'),
        type: z.enum(SEARCH_TYPES).optional().describe('Search type, default web'),
        filters,
        aggregationType: z.enum(['auto', 'byPage', 'byProperty']).optional(),
        dataState: z.enum(['final', 'all']).optional().describe('"all" includes fresh, not yet final data'),
        rowLimit: z.number().int().min(1).max(25000).default(100),
        startRow: z.number().int().min(0).default(0)
      },
      annotations: readOnly
    },
    wrap(async a => {
      const req: SearchAnalyticsRequest = {
        startDate: a.startDate,
        endDate: a.endDate,
        dimensions: a.dimensions,
        type: a.type,
        dimensionFilterGroups: filterGroups(a.filters),
        aggregationType: a.aggregationType,
        dataState: a.dataState,
        rowLimit: a.rowLimit,
        startRow: a.startRow
      };
      const r = await gsc.searchAnalytics(a.siteUrl, req);
      return {
        range: { startDate: a.startDate, endDate: a.endDate },
        rowCount: r.rows?.length ?? 0,
        rows: (r.rows ?? []).map(row => tidy(row, a.dimensions))
      };
    })
  );

  for (const dim of ['query', 'page'] as const) {
    server.registerTool(
      dim === 'query' ? 'top_queries' : 'top_pages',
      {
        title: dim === 'query' ? 'Top search queries' : 'Top pages',
        description: `Top ${dim === 'query' ? 'search queries' : 'pages'} for a property over the last N days (ending 2 days ago), sorted by clicks, with totals.`,
        inputSchema: {
          siteUrl,
          days,
          limit: z.number().int().min(1).max(1000).default(25),
          type: z.enum(SEARCH_TYPES).optional(),
          filters
        },
        annotations: readOnly
      },
      wrap(async a => {
        const range = periodEndingDaysAgo(a.days, 2);
        const r = await gsc.searchAnalytics(a.siteUrl, {
          ...range,
          dimensions: [dim],
          type: a.type,
          dimensionFilterGroups: filterGroups(a.filters),
          rowLimit: a.limit
        });
        return {
          range,
          totals: await totals(gsc, a.siteUrl, range, a.type),
          rows: (r.rows ?? []).map(row => tidy(row, [dim]))
        };
      })
    );
  }

  server.registerTool(
    'compare_periods',
    {
      title: 'Compare two periods',
      description:
        'Compares the last N days with the N days before (both ending 2 days ago): totals, and optionally the biggest gainers and losers by query or page.',
      inputSchema: {
        siteUrl,
        days,
        dimension: z.enum(['query', 'page', 'none']).default('query'),
        limit: z.number().int().min(1).max(100).default(15).describe('How many gainers and losers to return'),
        type: z.enum(SEARCH_TYPES).optional()
      },
      annotations: readOnly
    },
    wrap(async a => {
      const current = periodEndingDaysAgo(a.days, 2);
      const previous = periodEndingDaysAgo(a.days, 2 + a.days);
      const [curT, prevT] = await Promise.all([
        totals(gsc, a.siteUrl, current, a.type),
        totals(gsc, a.siteUrl, previous, a.type)
      ]);
      const result: Record<string, unknown> = {
        current: { ...current, ...curT },
        previous: { ...previous, ...prevT },
        change: {
          clicks: (curT.clicks as number) - (prevT.clicks as number),
          impressions: (curT.impressions as number) - (prevT.impressions as number),
          ctrPercentPoints: Math.round(((curT.ctrPercent as number) - (prevT.ctrPercent as number)) * 100) / 100,
          position: Math.round(((curT.position as number) - (prevT.position as number)) * 10) / 10
        }
      };
      if (a.dimension !== 'none') {
        const dim = a.dimension;
        const [cur, prev] = await Promise.all([
          gsc.searchAnalytics(a.siteUrl, { ...current, dimensions: [dim], type: a.type, rowLimit: 1000 }),
          gsc.searchAnalytics(a.siteUrl, { ...previous, dimensions: [dim], type: a.type, rowLimit: 1000 })
        ]);
        const map = new Map<string, { cur?: SearchAnalyticsRow; prev?: SearchAnalyticsRow }>();
        for (const r of cur.rows ?? []) map.set(r.keys?.[0] ?? '', { cur: r });
        for (const r of prev.rows ?? []) map.set(r.keys?.[0] ?? '', { ...map.get(r.keys?.[0] ?? ''), prev: r });
        const deltas = [...map.entries()].map(([key, v]) => ({
          [dim]: key,
          clicksNow: v.cur?.clicks ?? 0,
          clicksBefore: v.prev?.clicks ?? 0,
          clicksChange: (v.cur?.clicks ?? 0) - (v.prev?.clicks ?? 0),
          impressionsChange: (v.cur?.impressions ?? 0) - (v.prev?.impressions ?? 0),
          positionNow: v.cur ? Math.round(v.cur.position * 10) / 10 : null,
          positionBefore: v.prev ? Math.round(v.prev.position * 10) / 10 : null
        }));
        result.gainers = deltas.filter(d => d.clicksChange > 0).sort((x, y) => y.clicksChange - x.clicksChange).slice(0, a.limit);
        result.losers = deltas.filter(d => d.clicksChange < 0).sort((x, y) => x.clicksChange - y.clicksChange).slice(0, a.limit);
        result.note = 'Gainers and losers are drawn from the top 1000 rows of each period.';
      }
      return result;
    })
  );

  server.registerTool(
    'inspect_url',
    {
      title: 'Inspect a URL',
      description:
        "Runs Search Console's URL Inspection for one URL: index status, coverage, last crawl, canonical, mobile usability and rich results.",
      inputSchema: {
        siteUrl,
        inspectionUrl: z.string().url().max(2048).describe('Full URL to inspect; must belong to the property'),
        languageCode: z.string().max(10).optional().describe('e.g. "en-US"')
      },
      annotations: readOnly
    },
    wrap(async a => gsc.inspectUrl(a.siteUrl, a.inspectionUrl, a.languageCode))
  );

  server.registerTool(
    'list_sitemaps',
    {
      title: 'List sitemaps',
      description: 'Lists sitemaps submitted for a property, with status, errors, warnings and last download time.',
      inputSchema: { siteUrl },
      annotations: readOnly
    },
    wrap(async a => {
      const r = await gsc.listSitemaps(a.siteUrl);
      return { sitemaps: r.sitemap ?? [] };
    })
  );

  if (opts.enableWriteTools) {
    server.registerTool(
      'submit_sitemap',
      {
        title: 'Submit a sitemap (WRITE)',
        description:
          'WRITE ACTION: submits (or resubmits) a sitemap URL to Search Console for a property. This changes your Search Console settings. Only call when the owner explicitly asks.',
        inputSchema: {
          siteUrl,
          sitemapUrl: z.string().url().max(2048).describe('Full sitemap URL, e.g. https://example.com/sitemap.xml')
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      },
      wrap(async a => {
        await gsc.submitSitemap(a.siteUrl, a.sitemapUrl);
        return { submitted: a.sitemapUrl, siteUrl: a.siteUrl };
      })
    );
  }
}

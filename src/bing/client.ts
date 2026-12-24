import type { FetchLike } from '../gsc/client.js';

const BASE = 'https://ssl.bing.com/webmaster/api.svc/json';

/** Error from the Bing Webmaster API. Never carries the request URL, which holds the API key. */
export class BingApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export type BingQueryStats = {
  Query: string;
  Date: string;
  Impressions: number;
  Clicks: number;
  AvgImpressionPosition: number;
  AvgClickPosition: number;
};

export type BingTrafficStats = { Date: string; Clicks: number; Impressions: number };

const DOTNET_DATE = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/;

/** Turns "/Date(1316156400000-0700)/" into an ISO timestamp, drops "__type", recursively. */
export function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    const m = DOTNET_DATE.exec(value);
    return m ? new Date(Number(m[1])).toISOString() : value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== '__type') out[k] = normalize(v);
    }
    return out;
  }
  return value;
}

/** Thin wrapper over the Bing Webmaster Tools JSON API using an API key. */
export class BingClient {
  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  private async call<T>(method: 'GET' | 'POST', name: string, params: Record<string, string> = {}): Promise<T> {
    const qs = new URLSearchParams({ apikey: this.apiKey });
    if (method === 'GET') for (const [k, v] of Object.entries(params)) qs.set(k, v);
    const res = await this.fetchImpl(`${BASE}/${name}?${qs.toString()}`, {
      method,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: method === 'POST' ? JSON.stringify(params) : undefined,
      signal: AbortSignal.timeout(25_000)
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = `Bing Webmaster API error (${res.status})`;
      try {
        const parsed = JSON.parse(text) as { Message?: unknown; ErrorCode?: unknown };
        if (typeof parsed.Message === 'string') msg += `: ${parsed.Message.slice(0, 300)}`;
      } catch {
        // ignore non-JSON error bodies
      }
      throw new BingApiError(res.status, msg.split(this.apiKey).join('[key]'));
    }
    if (!text) return null as T;
    const parsed = JSON.parse(text) as { d?: unknown };
    return normalize('d' in parsed ? parsed.d : parsed) as T;
  }

  listSites() {
    return this.call<Array<{ Url: string; IsVerified: boolean }>>('GET', 'GetUserSites');
  }

  queryStats(siteUrl: string) {
    return this.call<BingQueryStats[]>('GET', 'GetQueryStats', { siteUrl });
  }

  pageStats(siteUrl: string) {
    return this.call<BingQueryStats[]>('GET', 'GetPageStats', { siteUrl });
  }

  queryPageStats(siteUrl: string, query: string) {
    return this.call<BingQueryStats[]>('GET', 'GetQueryPageStats', { siteUrl, query });
  }

  pageQueryStats(siteUrl: string, page: string) {
    return this.call<BingQueryStats[]>('GET', 'GetPageQueryStats', { siteUrl, page });
  }

  rankAndTrafficStats(siteUrl: string) {
    return this.call<BingTrafficStats[]>('GET', 'GetRankAndTrafficStats', { siteUrl });
  }

  crawlStats(siteUrl: string) {
    return this.call<Array<Record<string, unknown>>>('GET', 'GetCrawlStats', { siteUrl });
  }

  crawlIssues(siteUrl: string) {
    return this.call<Array<Record<string, unknown>>>('GET', 'GetCrawlIssues', { siteUrl });
  }

  urlInfo(siteUrl: string, url: string) {
    return this.call<Record<string, unknown>>('GET', 'GetUrlInfo', { siteUrl, url });
  }

  feeds(siteUrl: string) {
    return this.call<Array<Record<string, unknown>>>('GET', 'GetFeeds', { siteUrl });
  }

  urlSubmissionQuota(siteUrl: string) {
    return this.call<{ DailyQuota: number; MonthlyQuota: number }>('GET', 'GetUrlSubmissionQuota', { siteUrl });
  }

  submitUrl(siteUrl: string, url: string) {
    return this.call<null>('POST', 'SubmitUrl', { siteUrl, url });
  }

  submitFeed(siteUrl: string, feedUrl: string) {
    return this.call<null>('POST', 'SubmitFeed', { siteUrl, feedUrl });
  }
}

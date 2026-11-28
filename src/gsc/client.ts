export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const WEBMASTERS = 'https://www.googleapis.com/webmasters/v3';
const SEARCHCONSOLE = 'https://searchconsole.googleapis.com/v1';

export class GscApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export type SearchAnalyticsRequest = {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  type?: string;
  dimensionFilterGroups?: Array<{
    groupType?: 'and';
    filters: Array<{ dimension: string; operator: string; expression: string }>;
  }>;
  aggregationType?: string;
  rowLimit?: number;
  startRow?: number;
  dataState?: string;
};

export type SearchAnalyticsRow = {
  keys?: string[];
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

/** Thin wrapper over the Search Console REST API using a Google access token. */
export class GscClient {
  constructor(
    private readonly getToken: () => Promise<string>,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  private async call<T>(method: string, url: string, body?: unknown): Promise<T> {
    const token = await this.getToken();
    const res = await this.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25_000)
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = `Search Console API error (${res.status})`;
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } };
        if (parsed.error?.message) msg += `: ${parsed.error.message}`;
      } catch {
        // ignore non-JSON error bodies
      }
      throw new GscApiError(res.status, msg);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private site(siteUrl: string) {
    return `${WEBMASTERS}/sites/${encodeURIComponent(siteUrl)}`;
  }

  listSites() {
    return this.call<{ siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> }>('GET', `${WEBMASTERS}/sites`);
  }

  searchAnalytics(siteUrl: string, req: SearchAnalyticsRequest) {
    return this.call<{ rows?: SearchAnalyticsRow[]; responseAggregationType?: string }>(
      'POST',
      `${this.site(siteUrl)}/searchAnalytics/query`,
      req
    );
  }

  inspectUrl(siteUrl: string, inspectionUrl: string, languageCode?: string) {
    return this.call<Record<string, unknown>>('POST', `${SEARCHCONSOLE}/urlInspection/index:inspect`, {
      siteUrl,
      inspectionUrl,
      ...(languageCode ? { languageCode } : {})
    });
  }

  listSitemaps(siteUrl: string) {
    return this.call<{ sitemap?: Array<Record<string, unknown>> }>('GET', `${this.site(siteUrl)}/sitemaps`);
  }

  submitSitemap(siteUrl: string, feedpath: string) {
    return this.call<Record<string, unknown>>('PUT', `${this.site(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`);
  }
}

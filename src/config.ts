import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform(v => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const csv = z
  .string()
  .optional()
  .transform(v =>
    (v ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  /** Public https URL of this server, no trailing slash, e.g. https://gsc-mcp.up.railway.app */
  PUBLIC_URL: z
    .string()
    .url()
    .transform(v => v.replace(/\/+$/, '')),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  /** Comma-separated Google accounts allowed to sign in. Everyone else is refused. */
  ALLOWED_EMAILS: csv.refine(list => list.length > 0, 'ALLOWED_EMAILS must list at least one email'),
  /** 32 random bytes, base64 or hex. Encrypts everything stored at rest. */
  TOKEN_ENCRYPTION_KEY: z.string().min(1),
  /** Postgres connection string. If unset, a file store under DATA_DIR is used. */
  DATABASE_URL: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  /** Turns on tools that change data in Search Console (submit sitemap). Off by default. */
  ENABLE_WRITE_TOOLS: bool(false),
  /** Bing Webmaster Tools API key. When set, the bing_* tools are added. */
  BING_API_KEY: z.string().optional(),
  /** Exact redirect URIs OAuth clients may register. Defaults to Claude's hosted callback. */
  ALLOWED_REDIRECT_URIS: csv,
  /** Allow loopback redirect URIs (http://localhost/callback, http://127.0.0.1/callback) for Claude Code. */
  ALLOW_LOOPBACK_REDIRECTS: bool(true),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** Requests per minute per IP on /mcp. */
  MCP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /** Number of proxy hops in front of the app (Railway = 1). */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  NODE_ENV: z.string().default('production')
});

export type Config = {
  port: number;
  publicUrl: string;
  mcpUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  allowedEmails: Set<string>;
  encryptionKey: Buffer;
  databaseUrl?: string;
  dataDir: string;
  enableWriteTools: boolean;
  bingApiKey?: string;
  allowedRedirectUris: string[];
  allowLoopbackRedirects: boolean;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  mcpRateLimitPerMinute: number;
  trustProxyHops: number;
  googleScopes: string[];
};

export const DEFAULT_REDIRECT_URIS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

export function parseEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else {
    key = Buffer.from(trimmed, 'base64');
  }
  if (key.length !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes (generate with: openssl rand -base64 32)');
  }
  return key;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    // Only print variable names and messages, never values.
    const problems = parsed.error.issues.map(i => `  - ${i.path.join('.') || '(env)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const e = parsed.data;
  const publicUrl = new URL(e.PUBLIC_URL);
  const isLocal = publicUrl.hostname === 'localhost' || publicUrl.hostname === '127.0.0.1';
  if (publicUrl.protocol !== 'https:' && !isLocal) {
    throw new Error('PUBLIC_URL must use https');
  }
  const writeScope = 'https://www.googleapis.com/auth/webmasters';
  const readScope = 'https://www.googleapis.com/auth/webmasters.readonly';
  return {
    port: e.PORT,
    publicUrl: e.PUBLIC_URL,
    mcpUrl: `${e.PUBLIC_URL}/mcp`,
    googleClientId: e.GOOGLE_CLIENT_ID,
    googleClientSecret: e.GOOGLE_CLIENT_SECRET,
    allowedEmails: new Set(e.ALLOWED_EMAILS.map(s => s.toLowerCase())),
    encryptionKey: parseEncryptionKey(e.TOKEN_ENCRYPTION_KEY),
    databaseUrl: e.DATABASE_URL || undefined,
    dataDir: e.DATA_DIR,
    enableWriteTools: e.ENABLE_WRITE_TOOLS,
    bingApiKey: e.BING_API_KEY?.trim() || undefined,
    allowedRedirectUris: e.ALLOWED_REDIRECT_URIS.length ? e.ALLOWED_REDIRECT_URIS : DEFAULT_REDIRECT_URIS,
    allowLoopbackRedirects: e.ALLOW_LOOPBACK_REDIRECTS,
    accessTokenTtlSeconds: e.ACCESS_TOKEN_TTL_SECONDS,
    refreshTokenTtlSeconds: e.REFRESH_TOKEN_TTL_DAYS * 86400,
    mcpRateLimitPerMinute: e.MCP_RATE_LIMIT_PER_MINUTE,
    trustProxyHops: e.TRUST_PROXY_HOPS,
    googleScopes: ['openid', 'email', e.ENABLE_WRITE_TOOLS ? writeScope : readScope]
  };
}

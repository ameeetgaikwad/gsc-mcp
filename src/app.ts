import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { Config } from './config.js';
import type { Store } from './store/index.js';
import type { GoogleIdentity } from './oauth/google.js';
import { GoogleGatedOAuthProvider, SCOPE_READ, SCOPE_WRITE } from './oauth/provider.js';
import { GscClient, type FetchLike } from './gsc/client.js';
import { registerTools } from './gsc/tools.js';
import { BingClient } from './bing/client.js';
import { registerBingTools } from './bing/tools.js';
import { renderConsentPage, renderHomePage, renderMessagePage, renderPrivacyPage, renderTermsPage } from './pages.js';

export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';
export const SERVER_VERSION = '1.0.0';

export type AppDeps = {
  config: Config;
  store: Store;
  google: GoogleIdentity;
  fetchImpl?: FetchLike;
};

const noStore = (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  next();
};

export function createApp({ config, store, google, fetchImpl }: AppDeps) {
  const provider = new GoogleGatedOAuthProvider(config, store, google);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'none'"],
          styleSrc: ["'unsafe-inline'"],
          frameAncestors: ["'none'"],
          baseUri: ["'none'"],
          formAction: ["'none'"]
        }
      },
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: { maxAge: 31536000, includeSubDomains: true }
    })
  );

  // Access log without query strings, headers or bodies (they can carry codes, tokens or your data).
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      const p = req.originalUrl.split('?')[0];
      if (p === '/healthz') return;
      console.log(`[http] ${req.method} ${p} ${res.statusCode} ${Date.now() - start}ms`);
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/', (_req, res) => {
    res.type('html').send(renderHomePage());
  });

  // Public legal pages for the Google OAuth consent screen.
  app.get(['/privacy', '/pp', '/ppn', '/privacy-policy'], (_req, res) => {
    res.type('html').send(renderPrivacyPage());
  });
  app.get(['/terms', '/tos', '/ppn/tos', '/terms-of-service'], (_req, res) => {
    res.type('html').send(renderTermsPage());
  });

  const mcpUrl = new URL(config.mcpUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);

  // OAuth 2.1 authorization server: metadata, /authorize, /token, /register (DCR), /revoke.
  // The SDK applies its own rate limits to each of these endpoints.
  app.use(
    noStore,
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(config.publicUrl),
      resourceServerUrl: mcpUrl,
      scopesSupported: provider.supportedScopes,
      resourceName: 'Google Search Console (self-hosted)',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 }
    })
  );

  // Some clients look for protected resource metadata at the root path too.
  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.json({
      resource: mcpUrl.href,
      authorization_servers: [new URL(config.publicUrl).href],
      scopes_supported: provider.supportedScopes,
      resource_name: 'Google Search Console (self-hosted)'
    });
  });

  const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });

  app.get(GOOGLE_CALLBACK_PATH, noStore, loginLimiter, async (req, res) => {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const error = typeof req.query.error === 'string' ? req.query.error : undefined;
    if (!state || state.length > 200) {
      res.status(400).type('html').send(renderMessagePage('Sign-in link is not valid', 'Start again from Claude.'));
      return;
    }
    try {
      const result = await provider.completeGoogleLogin(state, code, error);
      if (result.kind === 'invalid') {
        res.status(400).type('html').send(renderMessagePage('Sign-in expired', 'This sign-in link expired or was already used. Start again from Claude.'));
        return;
      }
      if (result.kind === 'redirect') {
        res.redirect(302, result.url);
        return;
      }
      const target = new URL(result.redirectUri);
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' ${target.origin}`
      );
      res.type('html').send(
        renderConsentPage({
          consentToken: result.consentToken,
          clientName: result.client.client_name ?? 'An MCP client',
          redirectHost: target.host,
          email: result.email,
          canWrite: config.enableWriteTools
        })
      );
    } catch (err) {
      console.error('[auth] callback error:', (err as Error).message);
      res.status(500).type('html').send(renderMessagePage('Something went wrong', 'Try connecting again from Claude.'));
    }
  });

  app.post('/oauth/consent', noStore, loginLimiter, express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const token = typeof req.body?.consent_token === 'string' ? req.body.consent_token : '';
    const allow = req.body?.decision === 'allow';
    if (!token || token.length > 200) {
      res.status(400).type('html').send(renderMessagePage('Request is not valid', 'Start again from Claude.'));
      return;
    }
    try {
      const url = await provider.completeConsent(token, allow);
      if (!url) {
        res.status(400).type('html').send(renderMessagePage('Request expired', 'Start again from Claude.'));
        return;
      }
      res.redirect(302, url);
    } catch (err) {
      console.error('[auth] consent error:', (err as Error).message);
      res.status(500).type('html').send(renderMessagePage('Something went wrong', 'Try connecting again from Claude.'));
    }
  });

  // ---------- MCP endpoint (Streamable HTTP, stateless) ----------

  const mcpLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: config.mcpRateLimitPerMinute,
    standardHeaders: 'draft-7',
    legacyHeaders: false
  });
  const bearer = requireBearerAuth({
    verifier: provider,
    requiredScopes: [SCOPE_READ],
    resourceMetadataUrl,
    expectedResource: mcpUrl
  });

  app.post('/mcp', noStore, mcpLimiter, bearer, express.json({ limit: '256kb' }), async (req, res) => {
    const auth = req.auth!;
    const email = String(auth.extra?.email ?? '');
    const gsc = new GscClient(() => provider.googleAccessTokenFor(email), fetchImpl);
    const canWrite = config.enableWriteTools && auth.scopes.includes(SCOPE_WRITE);
    const instructions = config.bingApiKey
      ? "Access to the owner's Google Search Console and Bing Webmaster Tools. Google tools have no prefix (use list_sites first for exact property names); Bing tools start with bing_ (use bing_list_sites first for exact site URLs)."
      : "Read-only access to the owner's Google Search Console. Use list_sites first to get exact property names.";
    const server = new McpServer({ name: 'gsc-mcp', version: SERVER_VERSION }, { instructions });
    registerTools(server, gsc, { enableWriteTools: canWrite });
    if (config.bingApiKey) registerBingTools(server, new BingClient(config.bingApiKey, fetchImpl), { enableWriteTools: canWrite });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error('[mcp] request error:', (err as Error).message);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  };
  app.get('/mcp', mcpLimiter, bearer, methodNotAllowed);
  app.delete('/mcp', mcpLimiter, bearer, methodNotAllowed);

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Never leak stack traces or internals.
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[http] unhandled error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'server_error' });
  });

  return { app, provider };
}

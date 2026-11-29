import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { loadConfig } from '../config.js';
import { createStore, type Store } from '../store/index.js';
import { createApp, GOOGLE_CALLBACK_PATH } from '../app.js';
import type { GoogleIdentity } from '../oauth/google.js';
import type { GoogleGatedOAuthProvider } from '../oauth/provider.js';

const PORT = 39000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const MCP = `${BASE}/mcp`;
const CLAUDE_CB = 'https://claude.ai/api/mcp/auth_callback';
const OWNER = 'owner@example.com';
const GOOGLE_RT = 'google-refresh-token-SECRET-123';

const revoked: string[] = [];
const gscCalls: Array<{ url: string; auth: string | null }> = [];

const fakeGoogle: GoogleIdentity = {
  async buildAuthUrl({ state }) {
    return { url: `https://accounts.google.test/auth?state=${encodeURIComponent(state)}`, codeVerifier: 'google-verifier' };
  },
  async exchangeCode(code, verifier) {
    assert.equal(verifier, 'google-verifier');
    const scopes = ['openid', 'email', 'https://www.googleapis.com/auth/webmasters.readonly'];
    if (code === 'good') return { email: OWNER, emailVerified: true, refreshToken: GOOGLE_RT, grantedScopes: scopes };
    if (code === 'unverified') return { email: OWNER, emailVerified: false, refreshToken: 'x', grantedScopes: scopes };
    if (code === 'noscope') return { email: OWNER, emailVerified: true, refreshToken: GOOGLE_RT, grantedScopes: ['openid', 'email'] };
    return { email: 'stranger@example.com', emailVerified: true, refreshToken: 'stranger-rt', grantedScopes: scopes };
  },
  async getAccessToken(rt) {
    assert.equal(rt, GOOGLE_RT);
    return 'google-access-token';
  },
  async revoke(token) {
    revoked.push(token);
  }
};

const fakeFetch = async (url: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  gscCalls.push({ url, auth: headers.get('authorization') });
  if (url.endsWith('/webmasters/v3/sites')) {
    return new Response(JSON.stringify({ siteEntry: [{ siteUrl: 'sc-domain:nudgereply.com', permissionLevel: 'siteOwner' }] }), { status: 200 });
  }
  if (url.includes('/searchAnalytics/query')) {
    const body = JSON.parse(String(init?.body));
    const rows = body.dimensions?.length
      ? [{ keys: ['instagram dm automation'], clicks: 12, impressions: 300, ctr: 0.04, position: 7.34 }]
      : [{ clicks: 40, impressions: 1000, ctr: 0.04, position: 9.1 }];
    return new Response(JSON.stringify({ rows }), { status: 200 });
  }
  return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
};

let server: Server;
let store: Store;
let provider: GoogleGatedOAuthProvider;
let dataDir: string;

before(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gsc-mcp-test-'));
  const config = loadConfig({
    PORT: String(PORT),
    PUBLIC_URL: BASE,
    GOOGLE_CLIENT_ID: 'test-client',
    GOOGLE_CLIENT_SECRET: 'test-secret',
    ALLOWED_EMAILS: `${OWNER.toUpperCase()}`,
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    DATA_DIR: dataDir,
    TRUST_PROXY_HOPS: '0'
  });
  ({ store } = createStore({ dataDir, key: config.encryptionKey }));
  await store.init();
  const built = createApp({ config, store, google: fakeGoogle, fetchImpl: fakeFetch as typeof fetch });
  provider = built.provider;
  await new Promise<void>(resolve => {
    server = built.app.listen(PORT, () => resolve());
  });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  await store.close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

async function register(redirectUris = [CLAUDE_CB]) {
  return fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: redirectUris, token_endpoint_auth_method: 'client_secret_post', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] })
  });
}

async function startAuthorize(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  const u = new URL(`${BASE}/authorize`);
  const params = { response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CB, code_challenge: challenge, code_challenge_method: 'S256', state: 'claude-state', resource: MCP, scope: 'gsc:read', ...extra };
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return fetch(u, { redirect: 'manual' });
}

async function googleCallback(googleUrl: string, code: string) {
  const state = new URL(googleUrl).searchParams.get('state')!;
  return fetch(`${BASE}${GOOGLE_CALLBACK_PATH}?state=${encodeURIComponent(state)}&code=${code}`, { redirect: 'manual' });
}

function consentToken(html: string) {
  const m = html.match(/name="consent_token" value="([^"]+)"/);
  assert.ok(m, 'consent page has a token');
  return m[1]!;
}

async function consent(token: string, decision: 'allow' | 'deny') {
  return fetch(`${BASE}/oauth/consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ consent_token: token, decision }),
    redirect: 'manual'
  });
}

async function token(body: Record<string, string>) {
  return fetch(`${BASE}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
}

async function mcp(accessToken: string | null, body: unknown) {
  return fetch(MCP, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
    },
    body: JSON.stringify(body)
  });
}

const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } };

let client: { client_id: string; client_secret: string };

test('health check is public and minimal', async () => {
  const r = await fetch(`${BASE}/healthz`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(r.headers.get('x-powered-by'), null);
  assert.ok(r.headers.get('strict-transport-security'));
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
});

test('MCP endpoint rejects calls without a token, pointing to metadata', async () => {
  const r = await mcp(null, init);
  assert.equal(r.status, 401);
  const www = r.headers.get('www-authenticate') ?? '';
  assert.match(www, /^Bearer /);
  assert.match(www, /resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('MCP endpoint rejects a made-up token', async () => {
  const r = await mcp('gsc_at_madeup', init);
  assert.equal(r.status, 401);
  const r2 = await fetch(MCP, { method: 'GET', headers: { Authorization: 'Bearer nope' } });
  assert.equal(r2.status, 401);
});

test('OAuth metadata is published', async () => {
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, MCP);
  assert.deepEqual(prm.authorization_servers, [`${BASE}/`]);
  const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint);
  assert.ok(as.token_endpoint);
  assert.deepEqual(as.scopes_supported, ['gsc:read']);
});

test('client registration refuses redirect URIs that are not Claude or loopback', async () => {
  const bad = await register(['https://evil.example/callback']);
  assert.equal(bad.status, 400);
  const bad2 = await register([CLAUDE_CB, 'https://evil.example/cb']);
  assert.equal(bad2.status, 400);
  const loop = await register(['http://localhost:4567/callback']);
  assert.equal(loop.status, 201);
  const ok = await register();
  assert.equal(ok.status, 201);
  client = await ok.json();
  assert.ok(client.client_id && client.client_secret);
});

test('authorize refuses tokens for another resource', async () => {
  const { challenge } = pkce();
  const r = await startAuthorize(client.client_id, challenge, { resource: 'https://other.example/mcp' });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, CLAUDE_CB);
  assert.equal(loc.searchParams.get('error'), 'invalid_target');
});

test('authorize refuses unregistered redirect URIs without redirecting', async () => {
  const { challenge } = pkce();
  const r = await startAuthorize(client.client_id, challenge, { redirect_uri: 'https://evil.example/callback' });
  assert.equal(r.status, 400);
});

test('a Google account not on the allowlist is refused and its Google token revoked', async () => {
  const { challenge } = pkce();
  const r = await startAuthorize(client.client_id, challenge);
  assert.equal(r.status, 302);
  const g = r.headers.get('location')!;
  assert.ok(g.startsWith('https://accounts.google.test/auth'));
  assert.ok(!g.includes(OWNER), 'owner email is never revealed in the redirect');
  const cb = await googleCallback(g, 'stranger');
  assert.equal(cb.status, 302);
  const loc = new URL(cb.headers.get('location')!);
  assert.equal(loc.searchParams.get('error'), 'access_denied');
  assert.equal(loc.searchParams.get('state'), 'claude-state');
  assert.ok(revoked.includes('stranger-rt'));
});

test('an unverified email or missing Search Console scope is refused', async () => {
  for (const code of ['unverified', 'noscope']) {
    const { challenge } = pkce();
    const r = await startAuthorize(client.client_id, challenge);
    const cb = await googleCallback(r.headers.get('location')!, code);
    assert.equal(cb.status, 302);
    assert.equal(new URL(cb.headers.get('location')!).searchParams.get('error'), 'access_denied');
  }
});

test('a Google callback with an unknown or reused state is refused', async () => {
  const r = await fetch(`${BASE}${GOOGLE_CALLBACK_PATH}?state=forged&code=good`, { redirect: 'manual' });
  assert.equal(r.status, 400);
});

let tokens: { access_token: string; refresh_token: string };

test('full sign-in: owner signs in, allows, and gets tokens with PKCE', async () => {
  const { verifier, challenge } = pkce();
  const r = await startAuthorize(client.client_id, challenge);
  const g = r.headers.get('location')!;
  const cb = await googleCallback(g, 'good');
  assert.equal(cb.status, 200);
  assert.match(cb.headers.get('content-security-policy') ?? '', /form-action 'self' https:\/\/claude\.ai/);
  const html = await cb.text();
  assert.match(html, /Allow access to Search Console/);
  const ct = consentToken(html);

  // Replaying the Google callback does not work.
  const replay = await googleCallback(g, 'good');
  assert.equal(replay.status, 400);

  const c = await consent(ct, 'allow');
  assert.equal(c.status, 302);
  const loc = new URL(c.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, CLAUDE_CB);
  assert.equal(loc.searchParams.get('state'), 'claude-state');
  const code = loc.searchParams.get('code')!;
  assert.ok(code);

  // Consent token is single use.
  assert.equal((await consent(ct, 'allow')).status, 400);

  const base = { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CB, client_id: client.client_id, client_secret: client.client_secret, resource: MCP };
  const wrongVerifier = await token({ ...base, code_verifier: pkce().verifier });
  assert.equal(wrongVerifier.status, 400);
  const wrongSecret = await token({ ...base, code_verifier: verifier, client_secret: 'nope' });
  assert.ok([400, 401].includes(wrongSecret.status));
  assert.equal((await wrongSecret.json()).error, 'invalid_client');

  const ok = await token({ ...base, code_verifier: verifier });
  assert.equal(ok.status, 200);
  tokens = await ok.json();
  assert.ok(tokens.access_token.startsWith('gsc_at_'));
  assert.ok(tokens.refresh_token.startsWith('gsc_rt_'));

  // Codes are single use.
  const again = await token({ ...base, code_verifier: verifier });
  assert.equal(again.status, 400);
});

test('deny on the consent page sends access_denied', async () => {
  const { challenge } = pkce();
  const r = await startAuthorize(client.client_id, challenge);
  const cb = await googleCallback(r.headers.get('location')!, 'good');
  const c = await consent(consentToken(await cb.text()), 'deny');
  assert.equal(new URL(c.headers.get('location')!).searchParams.get('error'), 'access_denied');
});

test('with a token: initialize, list tools, call a tool', async () => {
  const r = await mcp(tokens.access_token, init);
  assert.equal(r.status, 200);
  const initRes = await r.json();
  assert.equal(initRes.result.serverInfo.name, 'gsc-mcp');

  const list = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  const names = list.result.tools.map((t: { name: string }) => t.name).sort();
  assert.deepEqual(names, ['compare_periods', 'inspect_url', 'list_sitemaps', 'list_sites', 'search_analytics', 'top_pages', 'top_queries']);
  assert.ok(!names.includes('submit_sitemap'), 'write tool is off by default');

  const call = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_sites', arguments: {} } })).json();
  assert.match(call.result.content[0].text, /sc-domain:nudgereply\.com/);
  assert.equal(gscCalls.at(-1)?.auth, 'Bearer google-access-token');

  const top = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'top_queries', arguments: { siteUrl: 'sc-domain:nudgereply.com', days: 7 } } })).json();
  const parsed = JSON.parse(top.result.content[0].text);
  assert.equal(parsed.rows[0].query, 'instagram dm automation');
  assert.equal(parsed.rows[0].ctrPercent, 4);
  assert.equal(parsed.totals.clicks, 40);

  const cmp = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'compare_periods', arguments: { siteUrl: 'sc-domain:nudgereply.com', days: 7 } } })).json();
  assert.ok(!cmp.result.isError);

  const bad = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_analytics', arguments: { siteUrl: 'ftp://x', startDate: '2026-01-01', endDate: '2026-01-31' } } })).json();
  assert.ok(bad.result?.isError || bad.error, 'invalid site is refused');

  const apiErr = await (await mcp(tokens.access_token, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_sitemaps', arguments: { siteUrl: 'https://unknown.example/' } } })).json();
  assert.equal(apiErr.result.isError, true);
  assert.match(apiErr.result.content[0].text, /Search Console API error \(404\)/);
});

test('refresh rotates tokens and a reused refresh token revokes the session', async () => {
  const body = { grant_type: 'refresh_token', client_id: client.client_id, client_secret: client.client_secret };
  const r = await token({ ...body, refresh_token: tokens.refresh_token });
  assert.equal(r.status, 200);
  const next = await r.json();
  assert.notEqual(next.refresh_token, tokens.refresh_token);
  assert.equal((await mcp(next.access_token, init)).status, 200);

  provider.refreshReuseGraceMs = 0;
  const reuse = await token({ ...body, refresh_token: tokens.refresh_token });
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, 'invalid_grant');
  // The whole session is gone, including the new tokens.
  assert.equal((await mcp(next.access_token, init)).status, 401);
  assert.equal((await mcp(tokens.access_token, init)).status, 401);
  assert.equal((await token({ ...body, refresh_token: next.refresh_token })).status, 400);
});

test('nothing sensitive is stored in plain text', async () => {
  const raw = await fs.readFile(path.join(dataDir, 'gsc-mcp-store.json'), 'utf8');
  assert.ok(raw.length > 0);
  for (const secret of [GOOGLE_RT, OWNER, client.client_secret, 'claude-state', CLAUDE_CB]) {
    assert.ok(!raw.includes(secret), `store must not contain ${secret.slice(0, 12)}…`);
  }
  assert.ok(!raw.includes(tokens.access_token) && !raw.includes(tokens.refresh_token));
});

test('privacy and terms pages are public', async () => {
  for (const p of ['/', '/privacy', '/pp', '/terms', '/tos', '/ppn/tos']) {
    const r = await fetch(`${BASE}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/, p);
  }
  const privacy = await (await fetch(`${BASE}/privacy`)).text();
  assert.match(privacy, /Privacy policy/);
  assert.match(privacy, /Limited Use/);
});

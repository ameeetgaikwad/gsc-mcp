import type { Response } from 'express';
import crypto from 'node:crypto';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Config } from '../config.js';
import { randomToken, sha256 } from '../crypto.js';
import type { Store } from '../store/index.js';
import type { GoogleIdentity } from './google.js';

export const SCOPE_READ = 'gsc:read';
export const SCOPE_WRITE = 'gsc:write';

const NS = {
  client: 'client',
  pending: 'pending',
  consent: 'consent',
  code: 'code',
  access: 'at',
  refresh: 'rt',
  google: 'google'
} as const;

const PENDING_TTL = 10 * 60;
const CONSENT_TTL = 5 * 60;
const CODE_TTL = 2 * 60;
const UNUSED_CLIENT_TTL = 24 * 60 * 60;

type PendingAuth = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
  googleCodeVerifier: string;
};

type ConsentRecord = PendingAuth & { email: string };

type CodeRecord = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  email: string;
};

type TokenRecord = {
  clientId: string;
  email: string;
  scopes: string[];
  family: string;
  expiresAt: number; // ms
};

type RefreshRecord = TokenRecord & { usedAt?: number };

export type GoogleTokenRecord = {
  email: string;
  refreshToken: string;
  scopes: string[];
  updatedAt: number;
};

export function isLoopbackRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

export class GoogleGatedOAuthProvider implements OAuthServerProvider {
  readonly supportedScopes: string[];
  /** A refresh token reused within this window is treated as a client retry, not theft. */
  refreshReuseGraceMs = 10_000;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly google: GoogleIdentity
  ) {
    this.supportedScopes = config.enableWriteTools ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];
  }

  // ---------- clients (Dynamic Client Registration) ----------

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: async (clientId: string) => this.store.get<OAuthClientInformationFull>(NS.client, clientId),
      registerClient: async client => {
        const full = client as OAuthClientInformationFull;
        if (!full.client_id) throw new InvalidClientMetadataError('client_id generation failed');
        if (!full.redirect_uris?.length) throw new InvalidClientMetadataError('redirect_uris is required');
        for (const uri of full.redirect_uris) {
          if (!this.isAllowedRedirect(String(uri))) {
            throw new InvalidClientMetadataError('redirect_uri is not allowed by this server');
          }
        }
        // Keep the stored record small and predictable.
        const record: OAuthClientInformationFull = {
          client_id: full.client_id,
          client_id_issued_at: full.client_id_issued_at,
          client_secret: full.client_secret,
          client_secret_expires_at: full.client_secret_expires_at,
          redirect_uris: full.redirect_uris.map(String),
          token_endpoint_auth_method: full.token_endpoint_auth_method,
          grant_types: full.grant_types,
          response_types: full.response_types,
          client_name: typeof full.client_name === 'string' ? full.client_name.slice(0, 100) : undefined,
          scope: full.scope
        };
        // Clients that never finish a sign-in disappear after a day.
        await this.store.set(NS.client, record.client_id, record, { ttlSeconds: UNUSED_CLIENT_TTL });
        return record;
      }
    };
  }

  isAllowedRedirect(uri: string): boolean {
    if (this.config.allowedRedirectUris.includes(uri)) return true;
    return this.config.allowLoopbackRedirects && isLoopbackRedirect(uri);
  }

  // ---------- authorize: send the browser to Google ----------

  private checkResource(resource?: URL) {
    if (!resource) return;
    const want = this.config.mcpUrl.replace(/\/$/, '');
    const got = resource.href.split('#')[0]!.replace(/\/$/, '');
    if (got !== want && got !== this.config.publicUrl) {
      throw new InvalidTargetError('This server only issues tokens for its own MCP endpoint');
    }
  }

  private pickScopes(requested?: string[]): string[] {
    // Unknown scopes (e.g. offline_access) are ignored; refresh tokens are always issued.
    const known = (requested ?? []).filter(s => this.supportedScopes.includes(s));
    return known.length ? known : [...this.supportedScopes];
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.checkResource(params.resource);
    if (!this.isAllowedRedirect(params.redirectUri)) {
      throw new InvalidClientMetadataError('redirect_uri is not allowed by this server');
    }
    const pendingId = randomToken('', 24);
    const { url, codeVerifier } = await this.google.buildAuthUrl({ state: pendingId });
    const pending: PendingAuth = {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: this.pickScopes(params.scopes),
      googleCodeVerifier: codeVerifier
    };
    await this.store.set(NS.pending, sha256(pendingId), pending, { ttlSeconds: PENDING_TTL });
    res.redirect(302, url);
  }

  // ---------- Google callback and consent (called from routes) ----------

  /** Ends a pending authorization with an error sent back to the client. */
  errorRedirect(redirectUri: string, state: string | undefined, error: string, description: string): string {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    u.searchParams.set('error_description', description);
    if (state) u.searchParams.set('state', state);
    return u.href;
  }

  /**
   * Finishes Google sign-in. Returns either a redirect (error) or a consent token for the consent page.
   * Only allowlisted, verified Google accounts get past this point.
   */
  async completeGoogleLogin(
    pendingId: string,
    googleCode: string | undefined,
    googleError: string | undefined
  ): Promise<
    | { kind: 'invalid' }
    | { kind: 'redirect'; url: string }
    | { kind: 'consent'; consentToken: string; client: OAuthClientInformationFull; email: string; redirectUri: string }
  > {
    const pending = await this.store.take<PendingAuth>(NS.pending, sha256(pendingId));
    if (!pending) return { kind: 'invalid' };
    const deny = (desc: string) => ({
      kind: 'redirect' as const,
      url: this.errorRedirect(pending.redirectUri, pending.state, 'access_denied', desc)
    });
    if (googleError || !googleCode) return deny('Google sign-in was cancelled');

    const client = await this.store.get<OAuthClientInformationFull>(NS.client, pending.clientId);
    if (!client) return { kind: 'invalid' };

    let login;
    try {
      login = await this.google.exchangeCode(googleCode, pending.googleCodeVerifier);
    } catch (err) {
      console.warn('[auth] Google code exchange failed:', (err as Error).message);
      return deny('Google sign-in failed');
    }

    if (!login.emailVerified || !this.config.allowedEmails.has(login.email)) {
      // Do not keep anything for accounts that are not allowed.
      if (login.refreshToken) await this.google.revoke(login.refreshToken);
      console.warn('[auth] refused sign-in from a Google account that is not on the allowlist');
      return deny('This Google account is not allowed to use this server');
    }

    const needScope = this.config.googleScopes.find(s => s.includes('webmasters'))!;
    if (!login.grantedScopes.includes(needScope)) {
      return deny('Search Console access was not granted on the Google consent screen');
    }

    const googleKey = sha256(login.email);
    if (login.refreshToken) {
      const rec: GoogleTokenRecord = {
        email: login.email,
        refreshToken: login.refreshToken,
        scopes: login.grantedScopes,
        updatedAt: Date.now()
      };
      await this.store.set(NS.google, googleKey, rec);
    } else if (!(await this.store.get<GoogleTokenRecord>(NS.google, googleKey))) {
      return deny('Google did not return a refresh token; remove the app at myaccount.google.com/permissions and try again');
    }

    const consentToken = randomToken('', 32);
    const rec: ConsentRecord = { ...pending, email: login.email };
    await this.store.set(NS.consent, sha256(consentToken), rec, { ttlSeconds: CONSENT_TTL });
    return { kind: 'consent', consentToken, client, email: login.email, redirectUri: pending.redirectUri };
  }

  /** The signed-in owner pressed Allow or Deny on the consent page. */
  async completeConsent(consentToken: string, allow: boolean): Promise<string | null> {
    const rec = await this.store.take<ConsentRecord>(NS.consent, sha256(consentToken));
    if (!rec) return null;
    if (!allow) return this.errorRedirect(rec.redirectUri, rec.state, 'access_denied', 'The owner denied access');

    const client = await this.store.get<OAuthClientInformationFull>(NS.client, rec.clientId);
    if (!client) return null;
    // The client is now trusted by the owner: keep it without expiry.
    await this.store.set(NS.client, client.client_id, client);

    const code = randomToken('gsc_code_', 32);
    const codeRec: CodeRecord = {
      clientId: rec.clientId,
      redirectUri: rec.redirectUri,
      codeChallenge: rec.codeChallenge,
      scopes: rec.scopes,
      email: rec.email
    };
    await this.store.set(NS.code, sha256(code), codeRec, { ttlSeconds: CODE_TTL });
    const u = new URL(rec.redirectUri);
    u.searchParams.set('code', code);
    if (rec.state) u.searchParams.set('state', rec.state);
    return u.href;
  }

  // ---------- token endpoint ----------

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const rec = await this.store.get<CodeRecord>(NS.code, sha256(authorizationCode));
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    // PKCE was already verified by the SDK against challengeForAuthorizationCode. Codes are single use.
    const rec = await this.store.take<CodeRecord>(NS.code, sha256(authorizationCode));
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    if (redirectUri !== undefined && redirectUri !== rec.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    this.checkResource(resource);
    if (!this.config.allowedEmails.has(rec.email)) throw new InvalidGrantError('Account is no longer allowed');
    return this.issueTokens(client.client_id, rec.email, rec.scopes, crypto.randomUUID());
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    this.checkResource(resource);
    const key = sha256(refreshToken);
    const rec = await this.store.get<RefreshRecord>(NS.refresh, key);
    if (!rec || rec.clientId !== client.client_id) throw new InvalidGrantError('Invalid refresh token');

    if (rec.usedAt !== undefined) {
      if (Date.now() - rec.usedAt >= this.refreshReuseGraceMs) {
        // A rotated refresh token came back: assume it was stolen and revoke the whole session.
        await this.revokeFamily(rec.family);
        console.warn('[auth] refresh token reuse detected; session revoked');
        throw new InvalidGrantError('Refresh token was already used');
      }
    }
    if (!this.config.allowedEmails.has(rec.email)) {
      await this.revokeFamily(rec.family);
      throw new InvalidGrantError('Account is no longer allowed');
    }
    let granted = rec.scopes;
    if (scopes?.length) {
      const wanted = scopes.filter(s => this.supportedScopes.includes(s));
      if (wanted.some(s => !rec.scopes.includes(s))) throw new InvalidScopeError('Cannot widen scopes on refresh');
      if (wanted.length) granted = wanted;
    }
    // Rotate: mark the old token used (kept briefly for reuse detection), issue a new pair.
    const remaining = Math.max(60, Math.floor((rec.expiresAt - Date.now()) / 1000));
    await this.store.set(NS.refresh, key, { ...rec, usedAt: rec.usedAt ?? Date.now() }, { ttlSeconds: remaining, group: rec.family });
    return this.issueTokens(client.client_id, rec.email, granted, rec.family);
  }

  private async issueTokens(clientId: string, email: string, scopes: string[], family: string): Promise<OAuthTokens> {
    const accessToken = randomToken('gsc_at_', 32);
    const refreshToken = randomToken('gsc_rt_', 32);
    const atTtl = this.config.accessTokenTtlSeconds;
    const rtTtl = this.config.refreshTokenTtlSeconds;
    const base = { clientId, email, scopes, family };
    await this.store.set(NS.access, sha256(accessToken), { ...base, expiresAt: Date.now() + atTtl * 1000 } satisfies TokenRecord, {
      ttlSeconds: atTtl,
      group: family
    });
    await this.store.set(NS.refresh, sha256(refreshToken), { ...base, expiresAt: Date.now() + rtTtl * 1000 } satisfies RefreshRecord, {
      ttlSeconds: rtTtl,
      group: family
    });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: atTtl,
      refresh_token: refreshToken,
      scope: scopes.join(' ')
    };
  }

  private async revokeFamily(family: string) {
    await this.store.deleteGroup(NS.access, family);
    await this.store.deleteGroup(NS.refresh, family);
  }

  // ---------- resource server side ----------

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const rec = await this.store.get<TokenRecord>(NS.access, sha256(token));
    if (!rec || rec.expiresAt <= Date.now()) throw new InvalidTokenError('Invalid or expired access token');
    if (!this.config.allowedEmails.has(rec.email)) throw new InvalidTokenError('Account is no longer allowed');
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      expiresAt: Math.floor(rec.expiresAt / 1000),
      resource: new URL(this.config.mcpUrl),
      extra: { email: rec.email }
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha256(request.token);
    const rec =
      (await this.store.get<TokenRecord>(NS.refresh, key)) ?? (await this.store.get<TokenRecord>(NS.access, key));
    if (rec && rec.clientId === client.client_id) await this.revokeFamily(rec.family);
  }

  // ---------- Google tokens for the tools ----------

  async googleAccessTokenFor(email: string): Promise<string> {
    const rec = await this.store.get<GoogleTokenRecord>(NS.google, sha256(email));
    if (!rec) throw new Error('No Google credentials stored; reconnect the connector');
    return this.google.getAccessToken(rec.refreshToken);
  }
}

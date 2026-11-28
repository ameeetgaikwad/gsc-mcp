import { CodeChallengeMethod, OAuth2Client } from 'google-auth-library';
import { sha256 } from '../crypto.js';

export type GoogleLoginResult = {
  email: string;
  emailVerified: boolean;
  refreshToken?: string;
  grantedScopes: string[];
};

/** The parts of Google OAuth this server needs. Swappable in tests. */
export interface GoogleIdentity {
  /** Builds the Google consent URL. Returns the URL and the PKCE verifier to keep server-side. */
  buildAuthUrl(opts: { state: string }): Promise<{ url: string; codeVerifier: string }>;
  exchangeCode(code: string, codeVerifier: string): Promise<GoogleLoginResult>;
  /** Returns a fresh Google access token for a stored refresh token. */
  getAccessToken(refreshToken: string): Promise<string>;
  revoke(token: string): Promise<void>;
}

export class RealGoogleIdentity implements GoogleIdentity {
  private readonly clients = new Map<string, { client: OAuth2Client; lastUsed: number }>();
  // Note: only the owner's refresh token is cached here, so the map stays tiny.

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly redirectUri: string,
    private readonly scopes: string[]
  ) {}

  private newClient() {
    return new OAuth2Client({ clientId: this.clientId, clientSecret: this.clientSecret, redirectUri: this.redirectUri });
  }

  async buildAuthUrl({ state }: { state: string }) {
    const client = this.newClient();
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent select_account',
      scope: this.scopes,
      state,
      include_granted_scopes: false,
      code_challenge: codeChallenge,
      code_challenge_method: CodeChallengeMethod.S256
    });
    return { url, codeVerifier };
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<GoogleLoginResult> {
    const client = this.newClient();
    const { tokens } = await client.getToken({ code, codeVerifier });
    if (!tokens.id_token) throw new Error('Google did not return an ID token');
    // Verifies signature, issuer, audience and expiry.
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: this.clientId });
    const payload = ticket.getPayload();
    if (!payload?.email) throw new Error('Google ID token has no email');
    return {
      email: payload.email.toLowerCase(),
      emailVerified: payload.email_verified === true,
      refreshToken: tokens.refresh_token ?? undefined,
      grantedScopes: (tokens.scope ?? '').split(' ').filter(Boolean)
    };
  }

  async getAccessToken(refreshToken: string): Promise<string> {
    // Cache one client per refresh token so Google access tokens are reused until they expire.
    const cacheKey = sha256(refreshToken);
    let entry = this.clients.get(cacheKey);
    if (!entry) {
      const client = this.newClient();
      client.setCredentials({ refresh_token: refreshToken });
      entry = { client, lastUsed: Date.now() };
      this.clients.set(cacheKey, entry);
    }
    entry.lastUsed = Date.now();
    const { token } = await entry.client.getAccessToken();
    if (!token) throw new Error('Could not get a Google access token');
    return token;
  }

  async revoke(token: string) {
    try {
      await this.newClient().revokeToken(token);
    } catch {
      // Best effort.
    }
    this.clients.delete(sha256(token));
  }
}

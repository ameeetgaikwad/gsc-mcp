# gsc-mcp

A small, self-hosted remote MCP server that lets Claude read your Google Search Console data. You host it (for example on Railway) and add it to Claude as a custom connector. Only Google accounts you allowlist can ever reach it.

## What it does

Tools (all read-only unless you turn on write tools):

| Tool | What it returns |
| --- | --- |
| `list_sites` | Properties your Google account can access |
| `search_analytics` | Full search analytics query: dimensions, filters, date range, search type, row limit, paging |
| `top_queries` / `top_pages` | Top queries or pages for the last N days (ending 2 days ago) plus totals |
| `compare_periods` | Last N days vs the N days before: totals, biggest gainers and losers by query or page |
| `inspect_url` | URL Inspection: index status, last crawl, canonical, mobile usability, rich results |
| `list_sitemaps` | Submitted sitemaps with status, errors and warnings |
| `submit_sitemap` | **Write.** Only exists when `ENABLE_WRITE_TOOLS=true` |

### Bing Webmaster Tools (optional)

Set `BING_API_KEY` and these tools appear on the same connector. Without the key, nothing Bing-related is exposed.

| Tool | What it returns |
| --- | --- |
| `bing_list_sites` | Sites in your Bing Webmaster account and whether each is verified |
| `bing_top_queries` / `bing_top_pages` | Top queries or pages over the last N days, summed from Bing's weekly data, with totals |
| `bing_query_pages` / `bing_page_queries` | Pages shown for one query, or queries one page was shown for |
| `bing_traffic_stats` | Daily clicks and impressions |
| `bing_crawl_stats` / `bing_crawl_issues` | Daily crawl counts, errors, pages in index; URLs with crawl issues |
| `bing_url_info` | Bing's index details for one URL (status, discovery and last crawl dates) |
| `bing_list_sitemaps` | Submitted sitemaps and feeds |
| `bing_url_submission_quota` | URLs you can still submit today and this month |
| `bing_submit_url` / `bing_submit_sitemap` | **Write.** Only exist when `ENABLE_WRITE_TOOLS=true` |

Bing reports query and page stats in weekly buckets, so periods are approximate to the week, unlike Search Console.

To get the key: sign in at <https://www.bing.com/webmasters>, add and verify your sites (you can import them from Search Console), then **Settings → API Access → API Key → Generate**. The key gives full access to your Bing Webmaster account, so keep it only in Railway's variables.

## How sign-in works

```
Claude ──(OAuth 2.1 + PKCE, DCR)──> gsc-mcp ──(OAuth + PKCE)──> Google sign-in
                                       │  checks: verified email on ALLOWED_EMAILS,
                                       │          Search Console scope granted
                                       ▼
                              "Allow access?" page ──> back to Claude with a code
```

- gsc-mcp is its own OAuth authorization server, as Claude's custom connectors expect (protected resource metadata, authorization server metadata, dynamic client registration, PKCE S256, refresh token rotation).
- The login step is Google. Anyone who is not on `ALLOWED_EMAILS` (or whose email is not verified) is refused, and the Google token they just created is revoked straight away.
- After Google, you see a short "Allow access?" page naming the app and where you'll be sent back. If you didn't just start connecting from Claude, press Deny.
- Claude gets its own short-lived access token (1 hour) and a rotating refresh token (30 days). It never sees your Google tokens. gsc-mcp keeps your Google refresh token, encrypted, and uses it to call the Search Console API.

## 1. Google Cloud setup

1. Go to <https://console.cloud.google.com/> and create a project (for example `gsc-mcp`).
2. **APIs & Services → Library**: enable **Google Search Console API**.
3. **APIs & Services → OAuth consent screen** (Google Auth Platform):
   - User type: **External**. App name: anything, e.g. `GSC MCP`. Support and developer email: yours.
   - **Data access / Scopes**: add `openid`, `.../auth/userinfo.email` and `https://www.googleapis.com/auth/webmasters.readonly`. Add `https://www.googleapis.com/auth/webmasters` only if you'll turn on write tools.
   - **Audience**: add your Google account as a **test user**.
   - Publishing status: while the app is in **Testing**, Google expires refresh tokens after 7 days, so you'd have to reconnect weekly. To avoid that, press **Publish app**. For a personal app using only these scopes you don't need Google verification; you'll just see an "unverified app" warning on your own sign-in, which you can click through (Advanced → Go to app). Nobody else can get in either way, because the server refuses every account not on `ALLOWED_EMAILS`.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Authorized redirect URI: `https://<your-service>.up.railway.app/oauth/google/callback` (add it once you know your Railway domain; you can edit it later).
   - Copy the **Client ID** and **Client secret**.

## 2. Deploy on Railway

1. Create a new project in your personal workspace, then **Deploy from GitHub repo** and pick this repo. Railway builds with the `Dockerfile` (see `railway.json`), and the health check is `/healthz`. Pushes to the default branch redeploy automatically.
2. Add a **Postgres** database to the same project (recommended). Tokens survive redeploys there.
   - No Postgres? Attach a **volume** mounted at `/data` instead. Without either, every redeploy logs you out.
3. Under the service's **Settings → Networking**, press **Generate Domain**. That's your `PUBLIC_URL`.
4. Set service **Variables**:

| Variable | Value |
| --- | --- |
| `PUBLIC_URL` | `https://<your-service>.up.railway.app` (no trailing slash) |
| `GOOGLE_CLIENT_ID` | from step 1.4 |
| `GOOGLE_CLIENT_SECRET` | from step 1.4 |
| `ALLOWED_EMAILS` | your Google account email (comma separated for more) |
| `TOKEN_ENCRYPTION_KEY` | output of `openssl rand -base64 32` |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (reference to the Postgres service) |
| `ENABLE_WRITE_TOOLS` | optional, `true` to allow `submit_sitemap` and the Bing submit tools (default off) |
| `BING_API_KEY` | optional, your Bing Webmaster API key; adds the `bing_*` tools |

Optional: `ACCESS_TOKEN_TTL_SECONDS` (3600), `REFRESH_TOKEN_TTL_DAYS` (30), `MCP_RATE_LIMIT_PER_MINUTE` (120), `ALLOW_LOOPBACK_REDIRECTS` (true, needed for Claude Code), `ALLOWED_REDIRECT_URIS` (defaults to Claude's hosted callbacks), `TRUST_PROXY_HOPS` (1).

5. Back in Google Cloud, make sure the OAuth client's redirect URI is exactly `${PUBLIC_URL}/oauth/google/callback`.
6. Open `${PUBLIC_URL}/healthz`; it should return `{"ok":true}`. The deploy log shows `store=postgres`, `bing=on` or `off`, and `allowed accounts=1`.

Keep `TOKEN_ENCRYPTION_KEY` safe and stable. Changing it logs everyone out (stored data can't be decrypted any more), which is also the quickest way to revoke everything.

## 3. Add it to Claude

1. In Claude: **Settings → Connectors → Add custom connector**.
2. Name: `Search Console`. URL: `${PUBLIC_URL}/mcp`. Leave the OAuth client ID and secret fields empty (the server supports dynamic client registration).
3. Press **Connect**, sign in with your allowlisted Google account, grant Search Console access, then press **Allow** on the gsc-mcp page.
4. In a chat, turn the connector on and ask: "List my Search Console sites".

Claude Code works too: `claude mcp add --transport http gsc ${PUBLIC_URL}/mcp`, then `/mcp` to sign in.

## Security

What protects your data:

- **No anonymous access.** Every `/mcp` call needs a valid bearer token, or it gets `401`. Tokens are only issued after Google sign-in by a verified email on `ALLOWED_EMAILS`, plus your press of Allow. Removing an email from `ALLOWED_EMAILS` blocks its existing tokens on the next request.
- **Least privilege.** Google scope is `webmasters.readonly` unless you set `ENABLE_WRITE_TOOLS=true`. Write tools also need the token to carry the `gsc:write` scope.
- **Encrypted at rest.** Every stored record (Google refresh token, client records, token metadata) is encrypted with AES-256-GCM, bound to its slot. Access tokens, refresh tokens and codes are stored only as SHA-256 hashes. A leaked database alone gives an attacker nothing usable.
- **OAuth hardening.** PKCE S256 on both legs (Claude → gsc-mcp, gsc-mcp → Google); single-use auth codes (2 minutes) and sign-in states (10 minutes); redirect URIs limited to Claude's callback and loopback; tokens bound to this server's `/mcp` resource; refresh token rotation with reuse detection (a replayed refresh token revokes the whole session); 1-hour access tokens; revocation endpoint; registered clients that never finish sign-in expire after a day.
- **Your email is never exposed.** It isn't in redirects, metadata or logs.
- **Logs** hold method, path, status and timing only. Never query strings, headers, bodies, tokens or Search Console data.
- **Bing API key** stays on the server. It's only sent to `ssl.bing.com`, and Bing error messages are passed to Claude without the request URL, so the key never reaches Claude or the logs.
- **Rate limits** on `/mcp`, the sign-in callback and every OAuth endpoint. **Security headers** via helmet: strict CSP, HSTS, no framing, no referrer, `Cache-Control: no-store` on auth responses.
- **Container** runs as the unprivileged `node` user. No secrets in the image or repo (`.gitignore` blocks `.env`).

Remaining risks to know about:

- Anyone with your Google account, or your Railway account, can reach the data. Use 2-step verification on both.
- Whoever holds the Railway variables (`TOKEN_ENCRYPTION_KEY` plus the database) can decrypt your Google refresh token. Railway itself is trusted here.
- Tool results go to Claude and are part of your conversations, like any connector.
- Anyone can call `/register` (rate limited, 20 per hour per IP) and start a sign-in, but they can't get past Google and the allowlist.
- If the Google app stays in Testing, you'll need to reconnect every 7 days.

To cut access instantly: remove your email from `ALLOWED_EMAILS` (or rotate `TOKEN_ENCRYPTION_KEY`) and redeploy, and revoke the app at <https://myaccount.google.com/permissions>.

## Develop locally

```bash
npm ci
cp .env.example .env   # fill in; PUBLIC_URL=http://localhost:3000 is allowed locally
npm run build && node --env-file=.env dist/index.js
npm test               # set TEST_DATABASE_URL to also test the Postgres store
```

For a local Google sign-in, add `http://localhost:3000/oauth/google/callback` as a redirect URI on the OAuth client.

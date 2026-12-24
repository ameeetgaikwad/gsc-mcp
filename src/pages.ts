const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; max-width: 440px; margin: 12vh auto; padding: 0 16px; }
  .card { border: 1px solid #8884; border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 8px 0; }
  .muted { opacity: .75; font-size: 14px; }
  .row { display: flex; gap: 12px; margin-top: 20px; }
  button { flex: 1; font: inherit; padding: 10px 14px; border-radius: 8px; border: 1px solid #8886; cursor: pointer; }
  button.primary { background: #1a73e8; color: #fff; border-color: #1a73e8; }
`;

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><div class="card">${body}</div></body></html>`;
}

export function renderMessagePage(title: string, message: string) {
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export function renderConsentPage(opts: {
  consentToken: string;
  clientName: string;
  redirectHost: string;
  email: string;
  canWrite: boolean;
}) {
  const access = opts.canWrite
    ? 'read your Search Console data and submit sitemaps'
    : 'read your Search Console data (read-only)';
  return page(
    'Allow access to Search Console?',
    `<h1>Allow access to Search Console?</h1>
<p><strong>${escapeHtml(opts.clientName)}</strong> wants to ${access}.</p>
<p class="muted">Signed in as ${escapeHtml(opts.email)}. After you allow it, you'll be sent back to <strong>${escapeHtml(opts.redirectHost)}</strong>. If you didn't just start connecting from Claude, press Deny.</p>
<form method="post" action="/oauth/consent">
  <input type="hidden" name="consent_token" value="${escapeHtml(opts.consentToken)}">
  <div class="row">
    <button type="submit" name="decision" value="deny">Deny</button>
    <button type="submit" name="decision" value="allow" class="primary">Allow</button>
  </div>
</form>`
  );
}

const LEGAL_UPDATED = '24 December 2026';

export function renderPrivacyPage() {
  return page(
    'Privacy policy',
    `<h1>Privacy policy</h1>
<p class="muted">Last updated ${LEGAL_UPDATED}</p>
<p>This is a private, single-user tool. It lets its owner's Claude read the owner's own Google Search Console data. Only Google accounts on the owner's allowlist can sign in; everyone else is refused.</p>
<p><strong>What it accesses:</strong> your Google account email (to check you are allowed in) and your Search Console data, read-only. It cannot change anything in Search Console unless write access is turned on by the owner.</p>
<p><strong>What it stores:</strong> the Google sign-in tokens needed to keep you connected, and short-lived access tokens for Claude. Everything stored is encrypted, and tokens are stored as hashes where possible. Search Console results are passed to Claude when asked for and are not stored by this service.</p>
<p><strong>Bing Webmaster Tools:</strong> if the owner adds a Bing Webmaster API key, the service also reads the owner's Bing Webmaster Tools data with that key. The key is kept in the server's configuration, never shown to Claude, and Bing results are not stored either.</p>
<p><strong>Sharing:</strong> no data is sold, shared or used for advertising. Data goes only between Google (and Bing, if enabled), this service and the Claude session that asked for it.</p>
<p><strong>Removing access:</strong> disconnect the connector in Claude, or remove this app's access at myaccount.google.com/permissions. Stored tokens expire on their own.</p>
<p>Use of information received from Google APIs follows the Google API Services User Data Policy, including the Limited Use requirements.</p>`
  );
}

export function renderTermsPage() {
  return page(
    'Terms of service',
    `<h1>Terms of service</h1>
<p class="muted">Last updated ${LEGAL_UPDATED}</p>
<p>This is a private tool run by its owner for their own use. It is not offered to the public, and access is limited to allowlisted Google accounts.</p>
<p>It is provided as is, without warranty. The owner may change or shut it down at any time.</p>
<p>By signing in you agree that this service may read your Search Console data on your behalf, as described in the <a href="/privacy">privacy policy</a>.</p>`
  );
}

export function renderHomePage() {
  return page(
    'Search Console MCP server',
    `<h1>Search Console MCP server</h1>
<p>A private connector that lets Claude read its owner's Google Search Console data. Add this address followed by /mcp as a custom connector in Claude.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of service</a></p>`
  );
}

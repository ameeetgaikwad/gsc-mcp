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

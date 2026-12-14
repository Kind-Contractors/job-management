// Shapes of real credentials that must never be committed. Used by scripts/scan-secrets.mjs (before a commit or push) and by
// tests/secretScan.test.ts (part of npm test). Findings are reported as file, line and rule name only - never the matched value.
// Deliberately narrow: each rule matches the documented format of one kind of credential, so ordinary code does not trip it.
// A test or document that needs a key-like value must use an obviously fake one such as `test-google-maps-key`.

export const SECRET_RULES = [
  { name: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}/ },
  { name: 'google-oauth-client-secret', re: /GOCSPX-[0-9A-Za-z_-]{20,}/ },
  { name: 'json-web-token', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'supabase-secret-key', re: /sb_secret_[A-Za-z0-9_-]{16,}/ },
  { name: 'supabase-publishable-key', re: /sb_publishable_[A-Za-z0-9_-]{16,}/ },
  { name: 'supabase-access-token', re: /sbp_[0-9a-f]{40}/ },
  { name: 'private-key-block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY( BLOCK)?-----/ },
  { name: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'stripe-live-key', re: /\b[rs]k_live_[0-9A-Za-z]{20,}/ },
  { name: 'openai-style-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: 'resend-api-key', re: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}/ },
];

/** Files never scanned: generated or vendored content, binaries by extension. */
export const SKIP_PATH = /(^|\/)(node_modules|dist|\.git)\/|(^|\/)package-lock\.json$|\.(png|jpe?g|gif|webp|ico|pdf|docx?|xlsx?|zip|gz|woff2?|ttf|mp4|mov)$/i;

/** Every rule that matches each line: [{ line (1-based), rule }]. The matched text is never returned. */
export function scanText(text) {
  const found = [];
  const lines = String(text).split(/\r?\n/);
  lines.forEach((l, i) => {
    for (const r of SECRET_RULES) if (r.re.test(l)) found.push({ line: i + 1, rule: r.name });
  });
  return found;
}

/** True for content that is probably binary (a NUL byte early on): such files are skipped. */
export const looksBinary = (buf) => buf.subarray(0, 8000).includes(0);

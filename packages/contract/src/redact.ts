// One redaction for both sides: the hook on the Mac, the reported route and the control plane's log.

export const REDACTED = '[redacted]';
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // also a key cut off before its end line
  /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  // The ones below start only where a run of their characters starts, or right after a fixed word (the lookbehinds), so a long run is
  // scanned once, not from every position in it: linear time on text that comes from outside.
  /(?<![\w-])sk-[\w-]{20,}/g, // sk- and sk-ant- API keys; not the end of a word such as task-
  /\bAKIA[A-Z0-9]{16}\b/g, // AWS access key IDs
  /(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}/g, // Stripe secret and restricted keys
  /(?<=\b[Bb]earer )[\w.~+/-]{20,}=*/g, // a bearer token
  /(?<=:\/\/)[^\s/@:]+:[^\s/@]+(?=@)/g, // a URL's user:password; before the email pattern, which would take password@host
  // A value after = or : whose name holds token, secret, password, passwd or api_key; the name stays. The lookbehind is bounded, so it
  // costs the same at every position. shortcut: a name more than 64 characters past its secret word, or more than 8 spaces on a side of
  // the = or :, keeps its value; widen the bounds if one shows up.
  /(?<=(?:token|secret|passw(?:or)?d|api[_-]key)[\w-]{0,64}["']?[ \t]{0,8}[=:][ \t]{0,8}["']?)[^\s'",;&]+/gi,
  /(?<![\w-])eyJ[\w-]*\.eyJ[\w-]*\.[\w-]*/g, // JWTs
  /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, // email addresses; git@ is the SSH user, not one
];

// Hides every given secret (the longest first), then anything shaped like a token, a key, a JWT or an email.
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets.filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) out = out.replaceAll(s, REDACTED);
  for (const p of PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

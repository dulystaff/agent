// One redaction for both sides: the hook on the Mac, the reported route and the control plane's log.

export const REDACTED = '[redacted]';

// A value whose name holds a secret word. The pieces are bounded, so a lookbehind made of them costs the same at every position.
// shortcut: a name more than 64 characters past its secret word (32 in a flag), or more than 8 spaces on a side of its = or :, keeps its
// value; widen the bounds if one shows up.
const WORD = String.raw`(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|credential)`;
// A setting: the name, then = or :, as in `DB_PASSWORD=` or `"api_key": `.
const SETTING = String.raw`${WORD}[\w-]{0,64}["']?[ \t]{0,8}[=:][ \t]{0,8}`;
// A name, then spaces: a flag (`--with-token `), a set (`aws configure set aws_secret_access_key `) or a .netrc line (`login alex password `).
const SPACED = String.raw`(?:(?:^|\s)--?|\bset[ \t]{1,8}|\blogin[ \t]{1,8}\S{1,100}[ \t]{1,8})[\w.-]{0,32}${WORD}[\w.-]{0,32}[ \t]{1,8}`;
const NAMED = `(?:${SETTING}|${SPACED})`;
const VALUE = String.raw`[^\s'",;&]+`; // an unquoted value ends at a space, a quote, or the , ; & that end one in a list or a URL query

const PATTERNS = [
  // PEM and PGP keys, also one cut off before its end line
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  // The ones below start only where a run of their characters starts, or right after a fixed word (the lookbehinds), so a long run is
  // scanned once, not from every position in it: linear time on text that comes from outside.
  /(?<![\w-])sk-(?:(?:ant|proj|svcacct|admin)-[\w-]{20,}|[A-Za-z0-9]{20,})/g, // Anthropic and OpenAI keys; not a name such as sk-learn-upgrade
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key IDs, lasting and temporary
  /(?<![\w-])(?:xox[abposr]|xapp)-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /(?<=hooks\.slack\.com\/services\/)[\w/]+/g, // the secret path of a Slack webhook URL
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\b(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9]{10,}/g, // Stripe secret, restricted and webhook keys
  /\bAIza[\w-]{30,}/g, // Google API keys
  /\bglpat-[\w-]{20,}/g, // GitLab tokens
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face tokens
  /(?<=\bauthorization["']?[ \t]{0,8}:[ \t]{0,8}["']?(?:basic|bearer|token)[ \t]{1,8})[\w.~+/-]+=*/gi, // an Authorization header's credentials
  /(?<=\bbearer[ \t]{1,8})[\w.~+/-]{20,}=*/gi, // a bearer token anywhere else
  /(?<=:\/\/)[^\s/@:]+:[^\s/@]+(?=@)/g, // a URL's user:password; before the email pattern, which would take password@host
  /(?<=(?:^|\s)(?:-u|--user)(?:[ \t]{1,8}|=)["']?[^\s:'"]{1,100}:)[^\s'"]+/g, // the password of curl's -u user:password
  // A named value; the name stays. A quoted one first, whole up to 256 characters; a longer one is hidden to its first space below.
  new RegExp(String.raw`(?<=${NAMED}")[^"\n]{1,256}(?=")|(?<=${NAMED}')[^'\n]{1,256}(?=')`, 'gi'),
  new RegExp(String.raw`(?<=${SPACED}["']?)(?!-)${VALUE}`, 'gi'), // never the next flag, as in `--token --verbose`
  new RegExp(String.raw`(?<=${SETTING}["']?)${VALUE}`, 'gi'),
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

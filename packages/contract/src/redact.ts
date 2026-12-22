// One redaction for both sides: the hook on the Mac, the reported route and the control plane's log.

export const REDACTED = '[redacted]';

// A value whose name holds a secret word. The pieces are bounded, so a lookbehind made of them costs the same at every position.
// shortcut: a name more than 64 characters past its secret word (32 in a flag), or more than 8 spaces on a side of its = or :, keeps its
// value; widen the bounds if one shows up.
const WORD = String.raw`(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|credential|(?:\b|_)pwd_)`; // PWD_ starts a name or sits inside one
const ENDING = String.raw`_(?:auth|pass|pwd)`; // a name that ends in one of these, such as NPM_AUTH or DB_PASS
// A setting: the name, then = or :, as in `DB_PASSWORD=` or `"api_key": `.
const SETTING = String.raw`(?:${WORD}[\w-]{0,64}|${ENDING})["']?[ \t]{0,8}[=:][ \t]{0,8}`;
// A name, then spaces: a flag (`--with-token `), a set (`aws configure set aws_secret_access_key `), a .netrc line (`login alex password `),
// or the flag --auth (`netlify deploy --auth `) or --pass (curl's key passphrase, openssl's -pass).
const SPACED = String.raw`(?:(?:(?:^|\s)--?|\bset[ \t]{1,8}|\blogin[ \t]{1,8}\S{1,100}[ \t]{1,8})[\w.-]{0,32}(?:${WORD}[\w.-]{0,32}|${ENDING})[ \t]{1,8}`
  + String.raw`|(?:^|\s)--?(?:auth|pass)(?:[ \t]{1,8}|=))`;
const COOKIE_FLAG = String.raw`(?:^|\s)(?:-b(?:[ \t]{0,8}|=)|--cookie(?:[ \t]{1,8}|=))`; // curl's cookie flags; -b may have its data attached
const NAMED = `(?:${SETTING}|${SPACED})`;
// A quoted value after a name, whole up to 256 characters (an escaped quote does not end it).
const QUOTED = (name: string, start = '') =>
  String.raw`(?<=${name}")${start}(?:[^"\\\n]|\\.){1,256}(?=")|(?<=${name}')${start}(?:[^'\\\n]|\\.){1,256}(?=')`;
const VALUE = String.raw`[^\s'",;&]+`; // an unquoted value ends at a space, a quote, or the , ; & that end one in a list or a URL query
// An Authorization header's name, and a known scheme, which stays in sight.
const SCHEME = String.raw`(?:basic|bearer|token|digest)`;
const AUTHORIZATION = String.raw`authorization["']?[ \t]{0,8}:[ \t]{0,8}["']?(?:${SCHEME}[ \t]{1,8})?`;

// The shapes a real secret has, whatever text is around it. The commit scan before a push looks for these alone (control-plane effects.ts).
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g; // PEM and PGP keys, also one cut off before its end line
const GITHUB_TOKEN = /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g; // ghp_, gho_, ghu_, ghs_, ghr_ and fine-grained tokens
// sk- keys. After a known prefix (Anthropic, OpenAI, OpenRouter, Langfuse, Helicone with its -eu, -rl and -cp forms, and others), a
// run of 20 or more letters, digits, _ and -. Otherwise the same run with an uppercase letter in its first 65 characters, whole
// (urlsafe keys), or 20 or more letters, digits and _ up to the first hyphen. So an all-lowercase hyphenated name such as
// sk-learn-upgrade stays, and one with an uppercase letter is hidden.
const SK_KEY = /(?<![\w-])sk-(?:(?:ant|proj|svcacct|admin|or-v1|None|lf|helicone)-[\w-]{20,}|(?=[\w-]{0,64}[A-Z])[\w-]{20,}|\w{20,})/g;
const AWS_ACCESS_KEY = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g; // AWS access key IDs, lasting and temporary
const JWT = /(?<![\w-])eyJ[\w-]*\.eyJ[\w-]*\.[\w-]*/g;
export const SECRET_SHAPES: readonly RegExp[] = [PRIVATE_KEY, GITHUB_TOKEN, SK_KEY, AWS_ACCESS_KEY, JWT];
// Whether the text holds one of those shapes. search() ignores the g flag's lastIndex, so the shared patterns keep no state between calls.
export const hasSecretShape = (text: string): boolean => SECRET_SHAPES.some((p) => text.search(p) !== -1);

const PATTERNS = [
  PRIVATE_KEY,
  GITHUB_TOKEN,
  // The ones below start only where a run of their characters starts, or right after a fixed word (the lookbehinds), so a long run is
  // scanned once, not from every position in it: linear time on text that comes from outside.
  SK_KEY,
  // AWS access key IDs, lasting and temporary. shortcut: a bare AWS secret access key has no prefix to find it by, so it is hidden only
  // after a secret name (aws_secret_access_key=); add a check of its 40-character shape if one is seen bare.
  AWS_ACCESS_KEY,
  /(?<![\w-])xox[abposr]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /(?<![\w-])xapp-\d+-[A-Za-z0-9-]{10,}/g, // Slack app tokens: xapp-, digits, then the key, so a branch such as xapp-config-loader stays
  /(?<=hooks\.slack\.com\/services\/)[\w/]+/g, // the secret path of a Slack webhook URL
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  // Stripe secret, restricted and webhook keys. shortcut: pk_live and pk_test keys are kept, as they are publishable, not secret; add
  // them if a publishable key ever needs hiding.
  /\b(?:[sr]k_(?:live|test)_|whsec_)[A-Za-z0-9]{10,}/g,
  /\bAIza[\w-]{35}(?![\w-])/g, // Google API keys: AIza and 35 more
  // GitLab tokens: glpat- and 20 or more, but not when the first 20 are all lowercase letters and hyphens, so a branch such as
  // glpat-rotation-script stays. About 1 in a million random tokens starts that way, against 1 in 25,000 for two hyphenated words.
  /\bglpat-(?![a-z-]{20})[\w-]{20,}/g,
  /\bhf_[A-Za-z0-9]{30,}/g, // Hugging Face tokens
  // The whole value of an Authorization header, whatever its scheme: inside quotes up to the closing one (an escaped quote does not
  // close it), otherwise to the end of the line. Here and in the two value patterns below, a lookahead for the value's first character
  // runs before the lookbehind, so a run of spaces does not run the lookbehind at every position.
  new RegExp(String.raw`(?![\s"'])(?<="${AUTHORIZATION})(?!${SCHEME}[ \t])(?:[^"\\\r\n]|\\.)+`, 'gi'),
  new RegExp(String.raw`(?![\s"'])(?<='${AUTHORIZATION})(?!${SCHEME}[ \t])(?:[^'\\\r\n]|\\.)+`, 'gi'),
  new RegExp(String.raw`(?=[^\s"'])(?<=(?:^|[^\w"'])${AUTHORIZATION})(?!${SCHEME}[ \t])[^\s"'][^\r\n]*`, 'gi'),
  // JSON inside a quoted string, its quotes escaped (\"Authorization\": \"Bearer abc\"): the value up to its own escaped quote.
  new RegExp(String.raw`(?![\s"'\\])(?<=\\["']authorization\\["'][ \t]{0,8}:[ \t]{0,8}\\["'](?:${SCHEME}[ \t]{1,8})?)(?!${SCHEME}[ \t])(?:[^"\\\r\n]|\\[^"])+`, 'gi'),
  /(?<=\bbearer[ \t]{1,8})[\w.~+/-]{20,}=*/gi, // a bearer token anywhere else
  /(?<=:\/\/)[^\s/@:]+:[^\s/@]+(?=@)/g, // a URL's user:password; before the email pattern, which would take password@host
  // a secret value in a URL query, signed S3 and Cloud Storage URLs included
  /(?<=[?&](?:key|sig|signature|auth|authorization|access_token|token|secret|password|x-amz-signature|x-goog-signature)=)[^&#\s'"]+/gi,
  /(?<=\bcookie["']?[ \t]{0,8}:[ \t]{0,8}["']?)[^\s"'][^\r\n"']*/gi, // the whole value of a Cookie or Set-Cookie header, to the end of its line
  // the password of curl's -u user:password, also attached as -ualex:pw, or with no user as -u :pw
  // shortcut: a user alone (-u abc, which may be a token) is kept here, as git push -u origin looks the same and a check for curl
  // before it is not linear time; the reporter's short form knows the tool and hides it. Add a check here if one reaches a log.
  /(?<=(?:^|\s)(?:-u[ \t]{0,8}|--user(?:[ \t]{1,8}|=))["']?[^\s:'"]{0,100}:)[^\s'"]+/g,
  // A named value; the name stays. A quoted one first; a longer one is hidden to its first space below.
  new RegExp(QUOTED(NAMED), 'gi'),
  // curl -b or --cookie with cookie data: quoted, a value with an = in it, whatever its first name; unquoted, one that starts with
  // name=. A cookie file or git checkout -b's branch has no =. Each branch checks one character first, so a run of spaces or of word
  // characters does not run its lookbehind at every position.
  new RegExp(String.raw`(?<=["'])(?:${QUOTED(COOKIE_FLAG, String.raw`(?=[^"'\\\n]{0,256}=)`)})`
    + String.raw`|(?=[\w.-])(?<=${COOKIE_FLAG})(?=[\w.-]{1,64}=)[^\s'"]+`, 'g'),
  // A flag's value, never the next flag, as in `--token --verbose`. shortcut: a password attached to -p (mysql -phunter22) is kept, as
  // it looks like -p8080; hide it if a command that takes one shows up in the record.
  new RegExp(String.raw`(?=[^\s'",;&-])(?<=${SPACED}["']?)${VALUE}`, 'gi'),
  new RegExp(String.raw`(?=[^\s'",;&])(?<=${SETTING}["']?)${VALUE}`, 'gi'),
  JWT,
  /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, // email addresses; git@ is the SSH user, not one
];

// Hides every given secret (the longest first), then anything shaped like a token, a key, a JWT or an email.
export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets.filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) out = out.replaceAll(s, REDACTED);
  try {
    for (const p of PATTERNS) out = out.replace(p, REDACTED);
  } catch {
    return REDACTED; // a run of millions of characters can overflow a pattern's backtrack stack: hide the whole text, never show or throw
  }
  return out;
}

// Cut to n UTF-16 units, as the contract's limits count, and never in half a character.
export const cut = (s: string, n: number): string => { const r = s.slice(0, n); return /[\uD800-\uDBFF]$/.test(r) ? r.slice(0, -1) : r; };
// A free text kept on the record: redact, then the cut, as [redacted] can be longer than what it hides.
export const redactAndCut = (s: string, n: number): string => cut(redact(s), n);

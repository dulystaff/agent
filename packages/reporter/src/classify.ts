// Which tool calls reach outside the working copy, and the short form of each that goes into the record (docs/design.md, "Your own
// sessions on the record"). Pure: it reads no file, no environment and no clock.
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { REPORTED_FILE_PATH_MAX, REPORTED_REPO_PATTERN, REPORTED_TEXT_MAX, redact, type ReportedKind } from '@dulystaff/contract';
import { CLAUDE_DIR, COMMAND_MAX, MCP_NAME_MAX, OUTWARD_PER_COMMAND_MAX, SHORT_FORM_SCAN_MAX, SUBSTITUTION_DEPTH_MAX, TEMP_DIRS } from './constants.ts';

export interface Outward { kind: ReportedKind; command: string; target: string | null }

// The fixed lists. A simple command counts when its command word, then its subcommand words, are one of these. Options are skipped
// before each subcommand word, and text further on (a commit message, an echo, a grep pattern) never counts.
const listed = (kind: ReportedKind, commands: string) => commands.split('|').map((c) => [c, kind] as const);
const COMMANDS = [
  ...listed('push', 'git push'),
  ...listed('pr_open', 'gh pr create|gh pr new'),
  ...listed('pr_merge', 'gh pr merge'),
  ...listed('pr_comment', 'gh pr comment|gh pr review'),
  ...listed('issue_open', 'gh issue create|gh issue new'),
  ...listed('issue_comment', 'gh issue comment'),
  ...listed('api_write', 'gh pr close|gh pr edit|gh pr reopen|gh pr ready|gh issue close|gh issue edit|gh issue reopen|gh issue delete|gh issue transfer'
    + '|gh repo create|gh repo delete|gh repo edit|gh workflow run|gh run rerun|gh secret set|gh secret delete|gh gist create'),
  ...listed('deploy', 'npm publish|npm pub|pnpm publish|yarn publish|yarn npm publish|bun publish|cargo publish|twine upload'
    + '|vercel deploy|netlify deploy|wrangler deploy|wrangler pages deploy|fly deploy|flyctl deploy|firebase deploy|railway up'
    + '|heroku container:push|heroku container:release|heroku releases:rollback|docker push|docker image push|podman push'
    + '|kubectl apply|kubectl delete|kubectl scale|kubectl patch|kubectl rollout restart|kubectl rollout undo|kubectl rollout pause|kubectl rollout resume'
    + '|helm install|helm upgrade|helm uninstall|terraform apply|terraform destroy|tofu apply|tofu destroy|gh release create|gh release upload|gh release delete'),
];
const RULES = new Map<string, { subs: string[]; kind: ReportedKind }[]>();
for (const [c, kind] of COMMANDS) {
  const [tool, ...subs] = c.split(' ') as [string, ...string[]];
  RULES.set(tool, [...(RULES.get(tool) ?? []), { subs, kind }]);
}
// The outward commands that depend on their arguments, not only on their words.
const PREDICATES = new Map<string, (w: string[], from: number) => ReportedKind | null>([
  ['gh', (w, from) => { const j = skipOptions(w, from, 'gh'); return w[j] === 'api' && apiWrites(w, j + 1) ? 'api_write' : null; }],
  ['curl', (w, from) => (curlWrites(w, from) ? 'api_write' : null)],
  ['scp', (w, from) => (toHost(positionals(w, from, 'scp')) ? 'deploy' : null)],
  ['rsync', (w, from) => (toHost(positionals(w, from, 'rsync')) ? 'deploy' : null)],
  ['ssh', (w, from) => (positionals(w, from, 'ssh').length > 1 ? 'api_write' : null)], // a host, then a command to run there
  ['aws', (w, from) => (toBucket(positionals(w, from, 'aws')) ? 'deploy' : null)],
  ['gcloud', (w, from) => (positionals(w, from, 'gcloud').slice(0, 3).includes('deploy') ? 'deploy' : null)],
  ['vercel', (w, from) => (w.indexOf('--prod', from) >= 0 ? 'deploy' : null)], // vercel deploys by default; --prod puts it live
]);
const TARGETED = new Set<ReportedKind>(['pr_merge', 'pr_comment', 'issue_comment']); // the kinds that name their PR or issue
// The options that take the next word as their value, by command. Any other word that starts with - is an option on its own.
const VALUE_OPTIONS = new Map(Object.entries({
  git: '-C -c --git-dir --work-tree --namespace', gh: '-R --repo', kubectl: '-n --namespace --context --kubeconfig',
  helm: '-n --namespace --kube-context --kubeconfig', docker: '-c --context -H --host --config', npm: '-w --workspace', pnpm: '-C --dir --filter -F',
  yarn: '--cwd', vercel: '-t --token -S --scope --cwd', gcloud: '--project --region --zone --account --configuration --format',
  aws: '--region --profile --endpoint-url --output --exclude --include --acl --storage-class --content-type --cache-control',
  ssh: '-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w', scp: '-c -F -i -J -l -o -P -S', rsync: '-e --rsh --exclude --include --filter -f',
  npx: '-p --package', bunx: '-p --package', pnpx: '-p --package', sudo: '-u -g -h -p -C', env: '-u -C -S', nice: '-n', timeout: '-s -k',
  caffeinate: '-t -w', xargs: '-I -n -L -P -s -E -d -J', exec: '-a', bash: '-o -O', sh: '-o -O', zsh: '-o -O', dash: '-o',
}).map(([tool, options]) => [tool, new Set(options.split(' '))]));
// Words that run the command after them, past their own options: wrappers, and package runners such as npx and pnpm dlx.
const WRAPPERS = new Set(['npx', 'bunx', 'pnpx', 'sudo', 'env', 'nice', 'timeout', 'caffeinate', 'xargs', 'exec', 'command', 'builtin', 'nohup', 'time']);
const RUNNERS = new Map([['npm', ['exec']], ['pnpm', ['dlx', 'exec']], ['yarn', ['dlx', 'exec', 'workspace']], ['bun', ['x']]]);
const RETRY = new Set(['pnpm', 'yarn', 'bun']); // pnpm wrangler deploy runs wrangler: when nothing matches, the rest is tried
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
const ALIASES = new Map([['netlify-cli', 'netlify'], ['firebase-tools', 'firebase']]); // npm packages by the command they install
const NAME_VALUE = /^[A-Za-z_]\w*\+?=/;
const DRY_RUN = /^(?:--dry-run(?:=.*)?|--help|-h|-help)$/s; // a dry run or a help page changes nothing
// The flags whose value is free text, shown as [text]: a message, a body, a title; gh's fields; curl's data (and not -b, its cookies).
const TEXT_FLAGS = new Set(['-m', '--message', '-b', '--body', '--body-file', '-t', '--title', '--subject', '--input']);
const TOOL_TEXT_FLAGS = new Map([
  ['gh', new Set([...TEXT_FLAGS, '-f', '-F', '--field', '--raw-field'])],
  ['curl', new Set(['-d', '--data', '--data-ascii', '--data-binary', '--data-raw', '--data-urlencode', '--json', '-F', '--form', '--form-string'])],
]);
const TEXT = '[text]';
const COOKIE = '[cookie]';
const COOKIE_HEADER = /^\s*(?:set-)?cookie\s*:/i;
const REF_SKIP = new Set(['--author-email', '-A', '--match-head-commit', '-R', '--repo']); // gh options whose value is not the PR
// A PR or issue: its number, or its URL on GitHub.
const REF = /^(?:(\d{1,10})|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/(\d{1,10})(?:[/?#]\S*)?)$/;
const GH_API_FIELDS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const GH_API_VALUES = new Set(['-H', '--header', '--hostname', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache']);
const HOST_PATH = /^(?:[\w.-]+@)?[\w.-]+:/; // host:path or user@host:path, and rsync:// URLs
const OPERATOR = /<<<|<<-|<<|&>>|&>|>>|>&|>\||<&|<>|<|>/y; // the redirects

export function classifyBash(command: string): Outward[] {
  const out: Outward[] = [];
  classifyInto(command.slice(0, COMMAND_MAX), 0, out);
  return out;
}

function classifyInto(command: string, level: number, out: Outward[]): void {
  const segs: string[][] = [];
  read(command, 0, level, segs);
  for (const w of segs) {
    if (out.length >= OUTWARD_PER_COMMAND_MAX) return;
    classifySegment(w, level, out);
  }
}

function classifySegment(w: string[], level: number, out: Outward[]): void {
  for (let at = commandAt(w); at < w.length; at = commandAt(w, skipOptions(w, at + 1, base(w[at]!)))) {
    const name = base(w[at]!);
    const inner = level < SUBSTITUTION_DEPTH_MAX ? shellString(name, w, at + 1) : null;
    if (inner !== null) return classifyInto(inner, level + 1, out);
    const hit = match(name, w, at + 1);
    if (hit !== null) {
      const dry = w.slice(at + 1).some((a) => DRY_RUN.test(a) || (hit.kind === 'push' && a === '-n'));
      if (!dry) out.push({ kind: hit.kind, command: shortForm(w), target: TARGETED.has(hit.kind) ? ref(w, hit.rest) : null });
      return;
    }
    if (!RETRY.has(name)) return;
  }
}

// A command word's name: its base name, without an @version, and a CLI package by its command (npx netlify-cli@latest is netlify).
function base(word: string): string {
  const name = word.slice(word.lastIndexOf('/') + 1);
  const version = name.indexOf('@', 1);
  const bare = version > 0 ? name.slice(0, version) : name;
  return ALIASES.get(bare) ?? bare;
}

// Where the command's own word is: past shell keywords, wrappers with their options and assignments, and package runners.
function commandAt(w: string[], i = 0): number {
  while (i < w.length) {
    const word = w[i]!;
    const name = base(word);
    if (word === 'function') i += 2; // function f { ... }
    else if (KEYWORDS.has(word)) i++;
    else if (WRAPPERS.has(name)) {
      i = skipOptions(w, i + 1, name) + (name === 'timeout' ? 1 : 0); // timeout's duration
      while (i < w.length && NAME_VALUE.test(w[i]!)) i++; // env and sudo take assignments
    } else {
      const j = skipOptions(w, i + 1, name);
      if (!RUNNERS.get(name)?.includes(w[j] ?? '')) return i;
      i = skipOptions(w, j + 1, 'npx') + (w[j] === 'workspace' ? 1 : 0); // yarn workspace <name> <command>
    }
  }
  return i;
}

function skipOptions(w: string[], i: number, tool: string): number {
  const takes = VALUE_OPTIONS.get(tool);
  while (i < w.length && w[i]!.length > 1 && w[i]![0] === '-') i += takes?.has(w[i]!) ? 2 : 1;
  return i;
}

function positionals(w: string[], from: number, tool: string): string[] {
  const out: string[] = [];
  for (let j = skipOptions(w, from, tool); j < w.length; j = skipOptions(w, j + 1, tool)) out.push(w[j]!);
  return out;
}

function match(name: string, w: string[], from: number): { kind: ReportedKind; rest: number } | null {
  for (const r of RULES.get(name) ?? []) {
    let j = from;
    if (r.subs.every((sub) => { j = skipOptions(w, j, name); return w[j++] === sub; })) return { kind: r.kind, rest: j };
  }
  const kind = PREDICATES.get(name)?.(w, from) ?? null;
  return kind === null ? null : { kind, rest: from };
}

// The command string of bash -c, sh -c or zsh -c, and the words of eval: the shell runs them as commands.
function shellString(name: string, w: string[], from: number): string | null {
  if (name === 'eval') return w.slice(from).join(' ');
  if (!SHELLS.has(name)) return null;
  let c = false;
  let j = from;
  for (; j < w.length && w[j]!.length > 1 && w[j]![0] === '-'; j += VALUE_OPTIONS.get(name)?.has(w[j]!) ? 2 : 1) c ||= /^-[a-zA-Z]*c/.test(w[j]!);
  return c && j < w.length ? w[j]! : null;
}

// gh api is a GET, or a POST once it has a field, unless -X or --method names the method. graphql is always a POST, so it counts only
// with a mutation in it.
function apiWrites(w: string[], from: number): boolean {
  let method: string | null = null;
  let fields = false;
  let endpoint: string | undefined;
  for (let j = from; j < w.length; j++) {
    const a = w[j]!;
    if (a === '-X' || a === '--method') method = w[++j] ?? '';
    else if (/^(?:-X|--method=)/.test(a)) method = a.replace(/^(?:-X=?|--method=)/, '');
    else if (GH_API_FIELDS.has(a)) { fields = true; j++; }
    else if (/^(?:-[fF]|--(?:raw-)?field=|--input=)/.test(a)) fields = true;
    else if (GH_API_VALUES.has(a)) j++;
    else if (!a.startsWith('-')) endpoint ??= a;
  }
  if (endpoint === 'graphql') return w.slice(from).some((a) => /\bmutation\b/.test(a));
  return method === null ? fields : method.toUpperCase() !== 'GET';
}

// curl sends something when it names a method other than GET or HEAD or, with no method, when it has data, a form or an upload, unless
// -G makes the data a query.
function curlWrites(w: string[], from: number): boolean {
  let method: string | null = null;
  let data = false;
  let get = false;
  for (let j = from; j < w.length; j++) {
    const a = w[j]!;
    if (a === '-X' || a === '--request') method = w[++j] ?? '';
    else if (/^(?:-X|--request=)/.test(a)) method = a.replace(/^(?:-X=?|--request=)/, '');
    else if (/^(?:-[dFT]|--data|--json|--form|--upload-file)/.test(a)) data = true;
    else if (a === '-G' || a === '--get') get = true;
  }
  return method !== null ? !/^(?:GET|HEAD)$/i.test(method) : data && !get;
}

const toHost = (p: string[]) => p.length > 1 && HOST_PATH.test(p.at(-1)!); // scp and rsync copy to their last path

// aws s3 cp, mv or sync with a bucket after the first path, or aws s3 rm of one.
function toBucket(p: string[]): boolean {
  const s3 = (x: string) => x.startsWith('s3://');
  if (p[0] !== 's3') return false;
  return p[1] === 'rm' ? p.slice(2).some(s3) : ['cp', 'mv', 'sync'].includes(p[1] ?? '') && p.slice(3).some(s3);
}

// The PR or issue a command names: the first number or GitHub URL that is not the value of a text flag or of another option.
function ref(w: string[], from: number): string | null {
  const text = textFlags('gh');
  for (let j = from; j < w.length; j++) {
    const prev = w[j - 1] ?? '';
    const m = text.has(prev) || REF_SKIP.has(prev) ? null : REF.exec(w[j]!);
    if (m) return `#${m[1] ?? m[2]}`;
  }
  return null;
}

const textFlags = (tool: string) => TOOL_TEXT_FLAGS.get(tool) ?? TEXT_FLAGS;

// A cookie, whatever its length or quoting, so it never reaches redact: curl's -b or --cookie data (a value with an =; one without
// is a cookie file, which stays), and a Cookie or Set-Cookie header in curl's -H or --header, wget's --header, or an httpie item.
function cookie(tool: string, prev: string, w: string): string | null {
  const data = (v: string) => v.includes('=');
  if (tool === 'curl') {
    if ((prev === '-b' || prev === '--cookie') && data(w)) return COOKIE;
    if (w.startsWith('--cookie=') && data(w.slice(9))) return `--cookie=${COOKIE}`;
    if (w.startsWith('-b') && w.length > 2 && data(w.slice(2))) return `-b${COOKIE}`;
  }
  if (tool === 'curl' || tool === 'wget') {
    if ((prev === '-H' || prev === '--header') && COOKIE_HEADER.test(w)) return COOKIE;
    const m = /^(--header=|-H)([\s\S]*)$/.exec(w);
    if (m && COOKIE_HEADER.test(m[2]!)) return `${m[1]}${COOKIE}`;
  }
  if ((tool === 'http' || tool === 'https') && COOKIE_HEADER.test(w)) return COOKIE; // httpie's header item, Cookie:a=b
  return null;
}

// A command's words as the record shows them. An assignment to env or sudo is left out. Cookies become [cookie], and a text flag's
// value [text], also when attached (--body=..., -bBody). A word that held a space, a quote, or a , ; or & gets quotes back. Then
// redact, then the cut.
export function shortForm(words: string[]): string {
  const at = commandAt(words);
  const tool = base(words[at] ?? '');
  const text = textFlags(tool);
  const shown = words.map((word, i) => {
    const w = cut(word, SHORT_FORM_SCAN_MAX);
    const eq = w.indexOf('=');
    const jar = i > at ? cookie(tool, words[i - 1]!, w) : null;
    return i < at && NAME_VALUE.test(w) ? null
      : jar !== null ? jar
      : i > at && text.has(words[i - 1]!) ? TEXT
      : eq > 0 && text.has(w.slice(0, eq)) ? `${w.slice(0, eq + 1)}${TEXT}`
      : w.length > 2 && w[1] !== '-' && text.has(w.slice(0, 2)) ? `${w.slice(0, 2)}${TEXT}`
      : quoted(w);
  });
  return short(shown.filter((s) => s !== null).join(' '), REPORTED_TEXT_MAX);
}

// redact reads a quoted value whole and an unquoted one only up to a space, a quote, or a , ; or &: so --token "abc def" must keep its
// quotes to hide both words. Single quotes when the word holds none, so a JSON value keeps the double quotes redact reads inside it. A
// setting's name stays outside, as in --token='abc def'.
function quoted(w: string): string {
  if (w !== '' && !/[\s'",;&]/.test(w)) return w;
  const m = /^([\w.-]+=)([\s\S]*)$/.exec(w);
  const [name, value] = m ? [m[1]!, m[2]!] : ['', w];
  if (!value.includes("'")) return `${name}'${value}'`;
  return `${name}"${value.includes('"') ? value.replace(/["\\]/g, '\\$&') : value}"`;
}

const cut = (s: string, n: number) => { const r = s.slice(0, n); return /[\uD800-\uDBFF]$/.test(r) ? r.slice(0, -1) : r; }; // never half a character
// New lines become spaces, as redact's quoted patterns stop at one; then redact, then the cut to n.
const short = (text: string, n: number) => cut(redact(text.replace(/[\r\n]+/g, ' ')), n);

// A Write or Edit, as the hook sees it.
export interface WriteCall {
  tool: string; // Write or Edit
  filePath: string; // tool_input.file_path: a relative one is read against cwd, and a leading ~/ is the home folder
  cwd: string; // the hook input's cwd
  root: string; // the repo root
  skip: string[]; // more folders a write may change without a receipt: the session's scratchpad_dir
  home: string;
  configDir: string | null; // CLAUDE_CONFIG_DIR, when set
}
const CONFIG_COUNTED = /^(?:settings(?:\.local)?\.json$|hooks(?:\/|$))/; // in Claude Code's config folder, only these count

// Every path should be canonical (realpath), as the hook makes them: with a symlinked checkout, or /tmp against /private/tmp, a write
// inside would look outside, and this module reads no file to find out.
// shortcut: paths compare case-sensitively, though APFS does not; a write in another case is a false receipt, never a missed one.
export function classifyWrite(c: WriteCall): Outward | null {
  const tilde = isAbsolute(c.home) && /^~(?:\/|$)/.test(c.filePath);
  const path = resolve(c.cwd, tilde ? c.home + c.filePath.slice(1) : c.filePath);
  const inside = (dir: string) => {
    if (!isAbsolute(dir)) return false; // an empty or relative entry (no scratchpad, say) would resolve against this process's folder
    const r = relative(dir, path);
    return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
  };
  if ([c.root, ...c.skip, ...TEMP_DIRS].some(inside)) return null;
  const config = [join(c.home, CLAUDE_DIR), c.configDir ?? ''].find(inside);
  if (config !== undefined && !CONFIG_COUNTED.test(relative(config, path))) return null;
  const shown = inside(c.home) ? join('~', relative(c.home, path)) : path;
  const verb = c.tool === 'Write' ? 'Wrote' : 'Edited';
  return { kind: 'file_outside', command: short(`${verb} ${shown}`, REPORTED_TEXT_MAX), target: short(shown, REPORTED_FILE_PATH_MAX) };
}

// A message: the tool part starts with a verb (send_message, SendMessage, reply), or has one after a word in camel case
// (chat_postMessage), or creates or adds a comment. Not a word that starts with a verb's letters (postgres_query), nor get_post.
const MESSAGE_VERB = /^(?:[Ss]end|[Pp]ost|[Rr]eply|[Ff]orward|[Pp]ublish)(?![a-z])|_(?:send|post|reply|forward|publish)(?=[A-Z])/;
const COMMENT = /(?:^|_)(?:create|add)_(?:\w+_)?comment$|^create_message$/;
// GitHub's write tools, by what they do; any other create_, merge_, push_, update_, delete_ or add_..comment tool is an api_write.
const GITHUB_TOOLS = new Map<string, ReportedKind>([['create_pull_request', 'pr_open'], ['merge_pull_request', 'pr_merge'], ['create_issue', 'issue_open'],
  ['add_issue_comment', 'issue_comment'], ['push_files', 'push'], ['create_or_update_file', 'push'], ['delete_file', 'push']]);
const GITHUB_WRITE = /^(?:create|merge|push|update|delete)_|^add_\w*comment/;

export function classifyMcp(toolName: string): Outward | null {
  const parts = toolName.slice(0, MCP_NAME_MAX).split('__');
  if (parts[0] !== 'mcp' || parts.length < 3) return null;
  const server = (parts.slice(1, -1).join('__').split('_').at(-1) ?? '').toLowerCase();
  let tool = parts.at(-1)!;
  if (tool.toLowerCase().startsWith(`${server}_`)) tool = tool.slice(server.length + 1); // slack_send_message is send_message
  const github = server === 'github' ? GITHUB_TOOLS.get(tool) ?? (GITHUB_WRITE.test(tool) ? 'api_write' : null) : null;
  const kind = github ?? (MESSAGE_VERB.test(tool) || COMMENT.test(tool) ? 'message' : null);
  return kind === null ? null : { kind, command: short(toolName, REPORTED_TEXT_MAX), target: null };
}

export const countOf = (toolName: string): 'read' | 'edit' | 'other' =>
  ['Read', 'Glob', 'Grep'].includes(toolName) ? 'read' : ['Write', 'Edit'].includes(toolName) ? 'edit' : 'other';

// owner/name from a GitHub remote: <user>@github.com:owner/name.git, ssh://<user>@github.com[:port]/owner/name, https://[user@]github.com/
// owner/name, or an SSH host alias (<user>@github-work:owner/name, set in ~/.ssh/config). null for any other host.
const HTTPS_REMOTE = /^https:\/\/(?:[^@/\s]+@)?github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
const SCP_REMOTE = /^[\w.-]+@([\w.-]+):([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;
const SSH_REMOTE = /^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/;
const GITHUB_SSH_HOST = /^(?:github\.com(?:-[\w.-]+)?|[\w-]+)$/i; // github.com, github.com-work, or an alias with no dot

export function repoFromRemote(url: string): string | null {
  const u = url.trim();
  const ssh = SCP_REMOTE.exec(u) ?? SSH_REMOTE.exec(u);
  const repo = HTTPS_REMOTE.exec(u)?.[1] ?? (ssh && GITHUB_SSH_HOST.test(ssh[1]!) ? ssh[2] : undefined);
  return repo !== undefined && REPORTED_REPO_PATTERN.test(repo) ? repo : null;
}

// The words of each simple command in a shell command line. It splits on && || ; | & ( ) and new lines outside quotes, honours single
// and double quotes, $'...' and backslashes, skips heredoc bodies, and drops redirects and leading NAME=value words. A $( ) substitution
// stays in its word as written, and the commands in it are listed too, since the shell runs them. (( )) and $(( )) are arithmetic.
// shortcut: backticks and process substitution are read as plain text; parse them if an outward command shows up hidden in one.
export function segments(command: string): string[][] {
  const out: string[][] = [];
  read(command, 0, 0, out);
  return out;
}

type Heredoc = { end: string; tabs: boolean };

// Reads simple commands into out, from `from` to the end or, inside a $( substitution (level > 0), to the ) that closes it. Returns
// where it stopped.
function read(s: string, from: number, level: number, out: string[][]): number {
  const st = { word: null as string | null, words: [] as string[], next: 'word' as 'word' | 'redirect' | 'heredoc' | 'heredoc-tabs' };
  const heredocs: Heredoc[] = [];
  let depth = 0;
  const add = (t: string) => { st.word = (st.word ?? '') + t; };
  const endWord = () => {
    if (st.word === null) return;
    if (st.next === 'heredoc' || st.next === 'heredoc-tabs') heredocs.push({ end: st.word, tabs: st.next === 'heredoc-tabs' });
    else if (st.next === 'word' && !(st.words.length === 0 && NAME_VALUE.test(st.word))) st.words.push(st.word);
    st.word = null;
    st.next = 'word';
  };
  const endSegment = () => {
    endWord();
    st.next = 'word';
    if (st.words.length > 0) out.push(st.words);
    st.words = [];
  };
  const substitution = (i: number) => {
    const end = level < SUBSTITUTION_DEPTH_MAX ? read(s, i + 2, level + 1, out) : i + 1; // too deep: $( is plain text
    add(s.slice(i, end + 1));
    return end + 1;
  };
  const arithmetic = (i: number, open: number) => { const end = closeArithmetic(s, open); add(s.slice(i, end)); return end; };
  let i = from;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\') {
      if (s[i + 1] !== '\n') add(s[i + 1] ?? ''); // a backslash and a new line join two lines
      i += 2;
    } else if (c === "'") {
      const e = s.indexOf("'", i + 1);
      const stop = e < 0 ? s.length : e;
      add(s.slice(i + 1, stop));
      i = stop + 1;
    } else if (c === '"') {
      add('');
      for (i++; i < s.length && s[i] !== '"';) {
        if (s[i] === '\\' && '$`"\\\n'.includes(s[i + 1] ?? 'x')) {
          if (s[i + 1] !== '\n') add(s[i + 1]!);
          i += 2;
        } else if (s.startsWith('$((', i)) i = arithmetic(i, i + 1);
        else if (s[i] === '$' && s[i + 1] === '(') i = substitution(i);
        else add(s[i++]!);
      }
      i++;
    } else if (c === '$' && s[i + 1] === "'") {
      i = ansiC(s, i + 2, add);
    } else if (s.startsWith('$((', i)) {
      i = arithmetic(i, i + 1);
    } else if (c === '(' && s[i + 1] === '(' && st.word === null) {
      i = arithmetic(i, i);
    } else if (c === '$' && s[i + 1] === '(') {
      i = substitution(i);
    } else if (c === ' ' || c === '\t') {
      endWord();
      i++;
    } else if (c === '#' && st.word === null) {
      const e = s.indexOf('\n', i); // a comment, to the end of its line
      i = e < 0 ? s.length : e;
    } else if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      if (st.words[0] === 'let') { // let x=1<<2: a shift, not a heredoc
        add(c);
        i++;
        continue;
      }
      if (st.word !== null && /^\d+$/.test(st.word)) st.word = null; // the 2 of 2>&1
      else endWord();
      OPERATOR.lastIndex = i;
      const op = OPERATOR.exec(s)![0];
      i += op.length;
      st.next = op === '<<' ? 'heredoc' : op === '<<-' ? 'heredoc-tabs' : 'redirect';
    } else if (';&|()\n'.includes(c)) {
      if (c === ')' && level > 0 && depth === 0) {
        endSegment();
        return i;
      }
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      endSegment();
      i++;
      if (c === '\n') i = skipHeredocs(s, i, heredocs);
    } else {
      add(c);
      i++;
    }
  }
  endSegment();
  return s.length;
}

// The index after the )) that closes the (( at i.
function closeArithmetic(s: string, i: number): number {
  for (let depth = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

// A $'...' string from i: a backslash escapes the next character, so \' does not end it. Returns the index after its closing quote.
function ansiC(s: string, i: number, add: (t: string) => void): number {
  let t = '';
  for (; i < s.length && s[i] !== "'"; i++) {
    const e = s[i] === '\\' && i + 1 < s.length ? s[++i]! : null;
    t += e === null ? s[i] : e === 'n' ? '\n' : e === 't' ? '\t' : e;
  }
  add(t);
  return i + 1;
}

// Skips the bodies of the heredocs opened on the line just ended: each runs to a line that is its word alone.
function skipHeredocs(s: string, i: number, heredocs: Heredoc[]): number {
  for (const h of heredocs.splice(0)) {
    for (let done = false; !done && i < s.length;) {
      const e = s.indexOf('\n', i);
      const line = s.slice(i, e < 0 ? s.length : e);
      i = e < 0 ? s.length : e + 1;
      done = (h.tabs ? line.replace(/^\t+/, '') : line) === h.end;
    }
  }
  return i;
}

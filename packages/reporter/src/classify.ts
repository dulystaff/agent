// Which tool calls reach outside the working copy, and the short form of each that goes into the record (docs/design.md, "Your own
// sessions on the record"). Pure: it reads no file, no environment and no clock.
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { REPORTED_FILE_PATH_MAX, REPORTED_REPO_PATTERN, REPORTED_TEXT_MAX, redact, type ReportedKind } from '@dulystaff/contract';
import {
  CLAUDE_DIR, COMMAND_MAX, MCP_NAME_MAX, OUTWARD_PER_COMMAND_MAX, READ_BUDGET, SHORT_FORM_SCAN_MAX, SUBSTITUTION_DEPTH_MAX, TEMP_DIRS,
} from './constants.ts';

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
  ['gcloud', (w, from) => (positionals(w, from, 'gcloud').slice(1, 3).includes('deploy') ? 'deploy' : null)], // gcloud run deploy; not gcloud deploy ...
  // vercel with no subcommand deploys; --prod puts it live
  ['vercel', (w, from) => (w.indexOf('--prod', from) >= 0 && positionals(w, from, 'vercel').length === 0 ? 'deploy' : null)],
]);
const TARGETED = new Set<ReportedKind>(['pr_merge', 'pr_comment', 'issue_comment']); // the kinds that name their PR or issue
// The options that take the next word as their value, by command. Any other word that starts with - is an option on its own.
const VALUE_OPTIONS = new Map(Object.entries({
  git: '-C -c --git-dir --work-tree --namespace', gh: '-R --repo', kubectl: '-n --namespace --context --kubeconfig',
  helm: '-n --namespace --kube-context --kubeconfig', docker: '-c --context -H --host --config', npm: '-w --workspace', pnpm: '-C --dir --filter -F',
  yarn: '--cwd', vercel: '-t --token -S --scope --cwd', gcloud: '--project --region --zone --account --configuration --format',
  aws: '--region --profile --endpoint-url --output --query --color --ca-bundle --cli-read-timeout --cli-connect-timeout --exclude --include --acl'
    + ' --storage-class --content-type --cache-control',
  ssh: '-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -P -p -Q -R -S -W -w', scp: '-c -F -i -J -l -o -P -S',
  rsync: '-e --rsh --exclude --include --filter -f --exclude-from --include-from --files-from --rsync-path --password-file --chmod --chown --log-file',
  npx: '-p --package', bunx: '-p --package', pnpx: '-p --package', sudo: '-u --user -g --group -h --host -p --prompt -C --close-from', env: '-u -C -S',
  nice: '-n', timeout: '-s -k', caffeinate: '-t -w', xargs: '-I -n -L -P -s -E -d -J -R', exec: '-a',
  bash: '-o -O --rcfile --init-file', sh: '-o -O --rcfile --init-file', zsh: '-o -O', dash: '-o',
}).map(([tool, options]) => [tool, new Set(options.split(' '))]));
// Words that run the command after them, past their own options: wrappers, and package runners such as npx and pnpm dlx.
const WRAPPERS = new Set(['npx', 'bunx', 'pnpx', 'sudo', 'env', 'nice', 'timeout', 'caffeinate', 'xargs', 'exec', 'command', 'builtin', 'nohup', 'time']);
const CALLERS = new Set(['npx', 'bunx', 'pnpx']); // npx -c "..." runs a shell string, as npm exec -c does
const RUNNERS = new Map([['npm', ['exec', 'x']], ['pnpm', ['dlx', 'exec']], ['yarn', ['dlx', 'exec', 'workspace']], ['bun', ['x']]]);
const RETRY = new Set(['pnpm', 'yarn', 'bun']); // pnpm wrangler deploy runs wrangler: when nothing matches, the rest is tried
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
// npm packages by the command they install
const ALIASES = new Map([['netlify-cli', 'netlify'], ['firebase-tools', 'firebase'], ['@netlify/cli', 'netlify'], ['@railway/cli', 'railway'], ['@vercel/cli', 'vercel']]);
const NAME_VALUE = /^[A-Za-z_]\w*\+?=/;
// A dry run or a help page changes nothing; --dry-run=false is a real run. -h is help except where it is another option.
const DRY_RUN = /^(?:--dry-?run(?:=(?!false$|0$|no$).*)?|--help|-help)$/s;
const H_NOT_HELP = new Set(['rsync', 'scp']); // rsync's -h is human-readable sizes
// The flags whose value is free text, shown as [text]: a message, a body, a title, and gh's fields. curl has its own, in curlShown.
const TEXT_FLAGS = new Set(['-m', '--message', '-b', '--body', '--body-file', '-t', '--title', '--subject', '--input']);
const GH_TEXT_FLAGS = new Set([...TEXT_FLAGS, '-f', '-F', '--field', '--raw-field']);
const textFlags = (tool: string) => (tool === 'gh' ? GH_TEXT_FLAGS : TEXT_FLAGS);
const TEXT = '[text]';
const COOKIE = '[cookie]';
const CREDENTIALS = '[credentials]';
const COOKIE_HEADER = /^\s*(?:set-)?cookie\s*:/i;
const CURL_VALUE_LETTERS = 'AbcCdDeEFHKmoPQrTtuUwxXyYz'; // curl's short options that take a value
const CURL_DATA = /^--(?:data(?:-ascii|-binary|-raw|-urlencode)?|json|form(?:-string)?)$/; // curl's long options whose value is data
const REF_SKIP = new Set(['--author-email', '-A', '--match-head-commit', '-R', '--repo']); // gh options whose value is not the PR
// A PR or issue: its number, or its URL on GitHub.
const REF = /^(?:(\d{1,10})|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/(\d{1,10})(?:[/?#]\S*)?)$/;
const GH_API_FIELDS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const GH_API_VALUES = new Set(['-H', '--header', '--hostname', '-q', '--jq', '-t', '--template', '-p', '--preview', '--cache']);
const HOST_PATH = /^(?:[\w.-]+@)?[\w.-]+:/; // host:path or user@host:path, and rsync:// URLs
const OPERATOR = /<<<|<<-|<<|&>>|&>|>>|>&|>\||<&|<>|<|>/y; // the redirects
const CUT_NOTE = ' (from a command not fully read)';

// An outward action found, before its short form is made: only the ones that are recorded get one.
interface Hit { kind: ReportedKind; w: string[]; at: number; rest: number; level: number }
// One command's read: whether it was cut at COMMAND_MAX, what is left of its READ_BUDGET, and whether that ran out.
interface Run { cut: boolean; left: number; spent: boolean }

export function classifyBash(command: string): Outward[] {
  const run: Run = { cut: command.length > COMMAND_MAX, left: READ_BUDGET, spent: false };
  const hits: Hit[] = [];
  classifyInto(run.cut ? command.slice(0, COMMAND_MAX) : command, 0, hits, run, true);
  const partial = run.cut || run.spent;
  const out = hits.slice(0, OUTWARD_PER_COMMAND_MAX).map((h): Outward => {
    const shown = h.kind === 'api_write' && base(h.w[h.at]!) === 'ssh' ? remoteShortForm(h.w, h.at, h.level) : shortForm(h.w);
    const command = partial ? cut(shown, REPORTED_TEXT_MAX - CUT_NOTE.length) + CUT_NOTE : shown;
    return { kind: h.kind, command, target: TARGETED.has(h.kind) ? ref(h.w, h.rest) : null };
  });
  // The record never just ends: what was left out is said, in a sentence that reads on its own.
  const more = hits.length - OUTWARD_PER_COMMAND_MAX;
  if (more > 0) out.push({ kind: 'api_write', command: `… and ${more} more outward action${more === 1 ? '' : 's'} not recorded`, target: null });
  if (run.cut) {
    out.push({ kind: 'api_write', command: `… and the command ran over ${COMMAND_MAX.toLocaleString('en-US')} characters, so it was not fully read`, target: null });
  }
  if (run.spent) out.push({ kind: 'api_write', command: '… and the command nests more text than the reporter reads, so it was not fully read', target: null });
  return out;
}

// listSubs: the commands in this text's $( ) substitutions are listed too. A shell string's are not, as the read of the command
// around it already listed them. shortcut: so a $( ) in a single-quoted shell string, as in bash -c 'echo $(git push)', is not read;
// read it there if an outward command shows up hidden in one.
// A function's body counts where it is defined, called or not: a false receipt at worst, never a missed one.
function classifyInto(command: string, level: number, hits: Hit[], run: Run, listSubs: boolean): void {
  if (command.length > run.left) {
    run.spent = true;
    return;
  }
  run.left -= command.length;
  const segs: string[][] = [];
  read({ s: command, pairs: null }, 0, level, false, segs, listSubs ? segs : null);
  for (const w of segs) classifySegment(w, level, hits, run);
}

function classifySegment(w: string[], level: number, hits: Hit[], run: Run): void {
  for (let at = commandAt(w); at < w.length; at = commandAt(w, skipOptions(w, at + 1, base(w[at]!)))) {
    const name = base(w[at]!);
    const inner = level < SUBSTITUTION_DEPTH_MAX ? shellString(name, w, at + 1) : null;
    if (inner !== null) return classifyInto(inner, level + 1, hits, run, false);
    const hit = match(name, w, at + 1);
    if (hit !== null) {
      // A dry-run flag may sit past the cut of a command not fully read, so there the action is kept, with a note that says so.
      if (run.cut || !dryRun(name, hit.kind, w, at + 1)) hits.push({ kind: hit.kind, w, at, rest: hit.rest, level });
      return;
    }
    if (!RETRY.has(name)) return;
  }
}

// Whether a dry-run or help flag of the tool is set. A text flag's value, or another option's, is not a flag.
function dryRun(name: string, kind: ReportedKind, w: string[], from: number): boolean {
  if (name === 'ssh') return false; // the words after the host are the remote command's
  const text = textFlags(name);
  const takes = VALUE_OPTIONS.get(name);
  for (let j = from; j < w.length; j++) {
    const a = w[j]!;
    const prev = w[j - 1]!;
    if (a === '--') return false;
    if (text.has(prev) || takes?.has(prev)) continue;
    if (DRY_RUN.test(a) || (a === '-h' && !H_NOT_HELP.has(name)) || (kind === 'push' && a === '-n')) return true;
    if (name === 'rsync' && /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) return true; // rsync -n and -avn
  }
  return false;
}

// A command word's name: its base name, without an @version, and a CLI package by its command (npx netlify-cli@latest is netlify).
function base(word: string): string {
  const scoped = /^@[\w.-]+\/[\w.-]+/.exec(word)?.[0]; // @scope/name, before any @version
  if (scoped !== undefined && ALIASES.has(scoped)) return ALIASES.get(scoped)!;
  const name = word.slice(word.lastIndexOf('/') + 1);
  const version = name.indexOf('@', 1);
  const bare = version > 0 ? name.slice(0, version) : name;
  return ALIASES.get(bare) ?? bare;
}

// Where the command's own word is: past shell keywords, wrappers with their options and assignments, and package runners. For
// npx -c "..." and npm exec -c "...", it is the -c, whose string is read as commands.
function commandAt(w: string[], i = 0): number {
  while (i < w.length) {
    const word = w[i]!;
    const name = base(word);
    if (word === 'function') i += 2; // function f { ... }
    else if (KEYWORDS.has(word)) i++;
    else if (WRAPPERS.has(name)) {
      i = skipOptions(w, i + 1, name) + (name === 'timeout' ? 1 : 0); // timeout's duration
      if (CALLERS.has(name) && calls(w[i - 1])) return i - 1;
      while (i < w.length && NAME_VALUE.test(w[i]!)) i++; // env and sudo take assignments
    } else {
      const j = skipOptions(w, i + 1, name);
      if (!RUNNERS.get(name)?.includes(w[j] ?? '')) return i;
      i = skipOptions(w, j + 1, 'npx') + (w[j] === 'workspace' ? 1 : 0); // yarn workspace <name> <command>
      if (calls(w[i - 1])) return i - 1;
    }
  }
  return i;
}
const calls = (option: string | undefined) => option === '-c' || option === '--call';

// Past a command's options, from i. A group of short options such as sudo -iu takes a value when its last option does.
function skipOptions(w: string[], i: number, tool: string): number {
  const takes = VALUE_OPTIONS.get(tool);
  while (i < w.length && w[i]!.length > 1 && w[i]![0] === '-') {
    const o = w[i]!;
    i += takes !== undefined && (takes.has(o) || (/^-[a-zA-Z]{2,}$/.test(o) && takes.has(`-${o.at(-1)}`))) ? 2 : 1;
  }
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

// The command string of bash -c, sh -c, zsh -c, npx -c and npm exec -c, and the words of eval: the shell runs them as commands.
function shellString(name: string, w: string[], from: number): string | null {
  if (name === 'eval') return w.slice(from).join(' ');
  if (calls(name)) return w[from] ?? null;
  if (!SHELLS.has(name)) return null;
  let c = false;
  let j = from;
  for (; j < w.length && w[j]!.length > 1 && w[j]![0] === '-'; j += VALUE_OPTIONS.get(name)?.has(w[j]!) ? 2 : 1) c ||= /^-[a-zA-Z]*c/.test(w[j]!);
  return c && j < w.length ? w[j]! : null;
}

// gh api is a GET, or a POST once it has a field, unless -X or --method names the method. graphql is always a POST, so it counts only
// with a mutation in it, or with a query from a file (--input, or -F query=@file), which cannot be read here.
function apiWrites(w: string[], from: number): boolean {
  let method: string | null = null;
  let fields = false;
  let fromFile = false;
  let endpoint: string | undefined;
  for (let j = from; j < w.length; j++) {
    const a = w[j]!;
    if (a === '-X' || a === '--method') method = w[++j] ?? '';
    else if (/^(?:-X|--method=)/.test(a)) method = a.replace(/^(?:-X=?|--method=)/, '');
    else if (GH_API_FIELDS.has(a) || /^(?:-[fF]|--(?:raw-)?field=|--input=)/.test(a)) {
      fields = true;
      const value = GH_API_FIELDS.has(a) ? w[++j] ?? '' : a.replace(/^(?:-[fF]|--(?:raw-)?field=|--input=)/, '');
      fromFile ||= a.startsWith('--input') || (/^(?:-F|--field)/.test(a) && /^[^=]*=@/.test(value));
    } else if (GH_API_VALUES.has(a)) j++;
    else if (!a.startsWith('-')) endpoint ??= a;
  }
  if (endpoint === 'graphql') return fromFile || w.slice(from).some((a) => /\bmutation\b/.test(a));
  return method === null ? fields : method.toUpperCase() !== 'GET';
}

// A curl short-option group, as -sSb or -sbVALUE: the option in it that takes a value, and that value when it is attached.
function curlShort(word: string): { flag: string; value: string | null } | null {
  if (!/^-[^-]/.test(word)) return null;
  for (let k = 1; k < word.length; k++) if (CURL_VALUE_LETTERS.includes(word[k]!)) return { flag: word[k]!, value: k + 1 < word.length ? word.slice(k + 1) : null };
  return null;
}

// curl sends something when it names a method other than GET or HEAD or, with no method, when it has data, a form or an upload, unless
// -G makes the data a query.
function curlWrites(w: string[], from: number): boolean {
  let method: string | null = null;
  let data = false;
  let get = false;
  for (let j = from; j < w.length; j++) {
    const a = w[j]!;
    if (a === '--request') method = w[++j] ?? '';
    else if (a.startsWith('--request=')) method = a.slice('--request='.length);
    else if (CURL_DATA.test(a.split('=')[0]!) || a.split('=')[0] === '--upload-file') {
      data = true;
      if (!a.includes('=')) j++;
    } else if (a === '--get') get = true;
    else if (/^-[^-]/.test(a)) {
      const s = curlShort(a);
      if (a.slice(1, s === null ? a.length : a.length - (s.value?.length ?? 0)).includes('G')) get = true;
      if (s === null) continue;
      const value = s.value ?? w[++j] ?? '';
      if (s.flag === 'X') method = value;
      else if ('dFT'.includes(s.flag)) data = true;
    }
  }
  return method !== null ? !/^(?:GET|HEAD)$/i.test(method) : data && !get;
}

const toHost = (p: string[]) => p.length > 1 && HOST_PATH.test(p.at(-1)!); // scp and rsync copy to their last path

// aws s3 cp or sync with a bucket after the first path, or aws s3 mv or rm with a bucket anywhere: mv removes from it.
function toBucket(p: string[]): boolean {
  const s3 = (x: string) => x.startsWith('s3://');
  if (p[0] !== 's3') return false;
  if (p[1] === 'rm' || p[1] === 'mv') return p.slice(2).some(s3);
  return (p[1] === 'cp' || p[1] === 'sync') && p.slice(3).some(s3);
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

// A command's words as the record shows them, then redact, then the cut.
export const shortForm = (words: string[]): string => short(shown(words), REPORTED_TEXT_MAX);

// ssh's short form shows its remote command as commands, so their text flags and cookies are hidden as in a local one. One quoted
// string is read as commands; several words are already one command's words, as written.
// Only recorded actions get one, so the cap on them bounds these reads: ten layers of ssh around 950 KB take about 130 ms.
function remoteShortForm(w: string[], at: number, level: number): string {
  const host = skipOptions(w, at + 1, 'ssh');
  const remote = w.slice(host + 1);
  const segs: string[][] = remote.length > 1 ? [remote] : [];
  if (remote.length === 1 && level < SUBSTITUTION_DEPTH_MAX) read({ s: remote[0]!, pairs: null }, 0, level + 1, false, segs, null);
  return short(`${shown(w.slice(0, host + 1))} ${segs.map(shown).join('; ')}`, REPORTED_TEXT_MAX);
}

// The words as shown, before redact. An assignment to env or sudo is left out. Cookies become [cookie], and a text flag's value
// [text], also when attached (--body=..., -bBody). A word that held a space, a quote, or a , ; or & gets quotes back.
function shown(words: string[]): string {
  const at = commandAt(words);
  const tool = base(words[at] ?? '');
  const text = textFlags(tool);
  return words.map((word, i) => {
    const w = cut(word, SHORT_FORM_SCAN_MAX);
    const prev = words[i - 1] ?? '';
    if (i < at) return NAME_VALUE.test(w) ? null : quoted(w);
    if (i === at) return quoted(w);
    if (tool === 'curl') return curlShown(prev, w) ?? quoted(w);
    const jar = cookie(tool, prev, w);
    const eq = w.indexOf('=');
    return jar !== null ? jar
      : text.has(prev) ? TEXT
      : eq > 0 && text.has(w.slice(0, eq)) ? `${w.slice(0, eq + 1)}${TEXT}`
      : w.length > 2 && w[1] !== '-' && text.has(w.slice(0, 2)) ? `${w.slice(0, 2)}${TEXT}`
      : quoted(w);
  }).filter((s) => s !== null).join(' ');
}

// A curl word as shown: cookie data (a value with an =; one without is a cookie file, which stays) and a Cookie or Set-Cookie header
// become [cookie], a user:password of -u or -U [credentials], and data [text], whatever their length or quoting, so they never reach
// redact. Short options may be grouped (-sSb).
function curlShown(prev: string, w: string): string | null {
  const p = curlShort(prev);
  const option = p !== null ? (p.value === null ? `-${p.flag}` : null) : prev.startsWith('--') ? prev : null;
  const value = (o: string | null, v: string) => (o === '-b' || o === '--cookie' ? (v.includes('=') ? COOKIE : null)
    : o === '-u' || o === '--user' || o === '-U' || o === '--proxy-user' ? (v.includes(':') ? CREDENTIALS : null) // a user alone is asked for its password
    : o === '-H' || o === '--header' ? (COOKIE_HEADER.test(v) ? COOKIE : null)
    : o === '-d' || o === '-F' || (o !== null && CURL_DATA.test(o)) ? TEXT : null);
  const asValue = value(option, w);
  if (asValue !== null) return asValue;
  const own = curlShort(w);
  if (own?.value != null) {
    const hidden = value(`-${own.flag}`, own.value);
    if (hidden !== null) return w.slice(0, w.length - own.value.length) + hidden;
  }
  const eq = w.indexOf('=');
  const hidden = eq > 0 && w.startsWith('--') ? value(w.slice(0, eq), w.slice(eq + 1)) : null;
  return hidden === null ? null : `${w.slice(0, eq + 1)}${hidden}`;
}

// A cookie in a wget or httpie command: a Cookie or Set-Cookie header in wget's --header or -H, or an httpie item, Cookie:a=b.
function cookie(tool: string, prev: string, w: string): string | null {
  if (tool === 'wget') {
    if ((prev === '-H' || prev === '--header') && COOKIE_HEADER.test(w)) return COOKIE;
    const m = /^(--header=|-H)([\s\S]*)$/.exec(w);
    if (m && COOKIE_HEADER.test(m[2]!)) return `${m[1]}${COOKIE}`;
  }
  if ((tool === 'http' || tool === 'https') && COOKIE_HEADER.test(w)) return COOKIE;
  return null;
}

// redact reads a quoted value whole and an unquoted one only up to a space, a quote, or a , ; or &: so --token "abc def" must keep its
// quotes to hide both words. Always single quotes, so a JSON value keeps the double quotes redact reads inside it. A quote inside gets
// a backslash, as redact reads it; a backslash is doubled only where it would end the quotes (before a quote, or last), so JSON's own
// \" stays as written. A setting's name stays outside, as in --token='abc def'.
function quoted(w: string): string {
  if (w !== '' && !/[\s'",;&]/.test(w)) return w;
  const m = /^([\w.-]+=)([\s\S]*)$/.exec(w);
  const [name, value] = m ? [m[1]!, m[2]!] : ['', w];
  const q = value.includes("'") && !value.includes('"') ? '"' : "'"; // a value with only single quotes in it keeps them as written
  const escaped = value.replace(new RegExp(String.raw`\\+(?=${q})|\\+$|${q}`, 'g'), (s) => (s === q ? `\\${q}` : s + s));
  return `${name}${q}${escaped}${q}`;
}

export const cut = (s: string, n: number) => { const r = s.slice(0, n); return /[\uD800-\uDBFF]$/.test(r) ? r.slice(0, -1) : r; }; // never half a character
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
// In Claude Code's config folder only these count: its settings, its hooks, the plugin lists, and a plugin's hooks.
// The plugin lists count too, as they turn plugins, and so their hooks, on.
const CONFIG_COUNTED =
  /^(?:settings(?:\.local)?\.json$|hooks(?:\/|$)|plugins\/(?:installed_plugins|known_marketplaces)\.json$|plugins\/(?:.*\/)?(?:hooks(?:\/|$)|hooks\.json$))/;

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
  // The config folder first: its settings and hooks count wherever it sits, also inside the repo (a dotfiles repo, or a session in ~).
  const config = [join(c.home, CLAUDE_DIR), c.configDir ?? ''].find(inside);
  if (config !== undefined ? !CONFIG_COUNTED.test(relative(config, path)) : [c.root, ...c.skip, ...TEMP_DIRS].some(inside)) return null;
  const shownPath = inside(c.home) ? join('~', relative(c.home, path)) : path;
  const verb = c.tool === 'Write' ? 'Wrote' : 'Edited';
  return { kind: 'file_outside', command: short(`${verb} ${shownPath}`, REPORTED_TEXT_MAX), target: short(shownPath, REPORTED_FILE_PATH_MAX) };
}

// A message: the tool part starts with a verb (send_message, SendMessage, reply), or has one after a word in camel case
// (chat_postMessage), or creates or adds a comment or a message, or creates a post. Not a word that starts with a verb's letters
// (postgres_query), nor get_post.
const MESSAGE_VERB = /^(?:[Ss]end|[Pp]ost|[Rr]eply|[Ff]orward|[Pp]ublish)(?![a-z])|_(?:send|post|reply|forward|publish)(?=[A-Z])/;
const COMMENT = /(?:^|_)(?:create|add)_(?:\w+_)?(?:comment|message)$|^(?:add|create)(?:[A-Z][a-z0-9]*)*Comment(?:To[A-Z]\w*)?$/;
const POST = /^create_?(?:[Tt]weet|[Pp]ost|[Ss]tatus|[Tt]oot)$/;
// GitHub's write tools, by what they do; any other create_, merge_, push_, update_, delete_, rerun_, fork_, request_, submit_ or ..._write
// tool, or add_..comment, is an api_write.
const GITHUB_TOOLS = new Map<string, ReportedKind>([['create_pull_request', 'pr_open'], ['merge_pull_request', 'pr_merge'], ['create_issue', 'issue_open'],
  ['issue_write', 'issue_open'], ['add_issue_comment', 'issue_comment'], ['push_files', 'push'], ['create_or_update_file', 'push'], ['delete_file', 'push'],
  ['pull_request_review_write', 'pr_comment'], ['submit_pending_pull_request_review', 'pr_comment'], ['sub_issue_write', 'api_write'], ['run_workflow', 'api_write']]);
const GITHUB_WRITE = /^(?:create|merge|push|update|delete|rerun|fork|request|submit)_|_write$|^add_\w*comment/;

export function classifyMcp(toolName: string): Outward | null {
  const parts = toolName.slice(0, MCP_NAME_MAX).split('__');
  if (parts[0] !== 'mcp' || parts.length < 3) return null;
  const full = parts.slice(1, -1).join('__').toLowerCase();
  const server = full.split('_').at(-1) ?? '';
  let tool = parts.at(-1)!;
  if (tool.toLowerCase().startsWith(`${server}_`)) tool = tool.slice(server.length + 1); // slack_send_message is send_message
  // A GitHub server: github (claude_ai_GitHub too), or a name that starts with github- or github_; not githubstats.
  const isGitHub = server === 'github' || /^github[-_]/.test(full);
  const github = isGitHub ? GITHUB_TOOLS.get(tool) ?? (GITHUB_WRITE.test(tool) ? 'api_write' : null) : null;
  const kind = github ?? (MESSAGE_VERB.test(tool) || COMMENT.test(tool) || POST.test(tool) ? 'message' : null);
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
// stays in its word as written, and the commands in it are listed too, since the shell runs them. Real (( )) and $(( )) arithmetic is
// one word.
// shortcut: backticks and process substitution are read as plain text; parse them if an outward command shows up hidden in one.
export function segments(command: string): string[][] {
  const out: string[][] = [];
  read({ s: command, pairs: null }, 0, 0, false, out, out);
  return out;
}

type Heredoc = { end: string; tabs: boolean };
// A text being read, and its paren pairs once they are needed. The substitutions in it share them; another text gets its own.
interface Text { s: string; pairs: Pairs | null }
// Where each ( closes (-1 if it never does), and a running count of $( and backticks, so whether a span holds one is one subtraction.
interface Pairs { close: Int32Array; subs: Int32Array }

// Reads simple commands from `from`: to the end or, inside a $( substitution (nested), to the ) that closes it. Its own commands go to
// out and the commands of its substitutions to subs, each only when given. level counts the substitutions and shell strings around
// it. Returns where it stopped.
function read(t: Text, from: number, level: number, nested: boolean, out: string[][] | null, subs: string[][] | null): number {
  const s = t.s;
  const st ={ word: null as string | null, words: [] as string[], next: 'word' as 'word' | 'redirect' | 'heredoc' | 'heredoc-tabs' };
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
    if (st.words.length > 0) out?.push(st.words);
    st.words = [];
  };
  const substitution = (i: number) => {
    const end = level < SUBSTITUTION_DEPTH_MAX ? read(t, i + 2, level + 1, true, subs, subs) : i + 1; // too deep: $( is plain text
    add(s.slice(i, end + 1));
    return end + 1;
  };
  // (( or $(( at i, when it is real arithmetic, as bash reads it: the inner ( closes right before the outer one, and no $( or backtick
  // is inside. Its end, past the )), or null, and the ( opens a subshell, as in ((git push); (true)).
  const arithmetic = (i: number) => {
    const open = s[i] === '$' ? i + 1 : i;
    if (s[open] !== '(' || s[open + 1] !== '(' || (s[i] === '(' && st.word !== null)) return null;
    const p = (t.pairs ??= pairsOf(s));
    const inner = p.close[open + 1]!;
    if (inner < 0 || s[inner + 1] !== ')') return null;
    const end = inner + 2;
    return p.subs[end]! - p.subs[open]! === 0 ? end : null;
  };
  let i = from;
  while (i < s.length) {
    const c = s[i]!;
    const arith = c === '$' || c === '(' ? arithmetic(i) : null;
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
        const a = s[i] === '$' ? arithmetic(i) : null;
        if (s[i] === '\\' && '$`"\\\n'.includes(s[i + 1] ?? 'x')) {
          if (s[i + 1] !== '\n') add(s[i + 1]!);
          i += 2;
        } else if (a !== null) {
          add(s.slice(i, a));
          i = a;
        } else if (s[i] === '$' && s[i + 1] === '(') i = substitution(i);
        else add(s[i++]!);
      }
      i++;
    } else if (c === '$' && s[i + 1] === "'") {
      i = ansiC(s, i + 2, add);
    } else if (arith !== null) {
      add(s.slice(i, arith));
      i = arith;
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
      if (c === ')' && nested && depth === 0) {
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

// One pass over a text, the first time a (( is met in it: so a long run of (( costs no more than one read.
function pairsOf(s: string): Pairs {
  const close = new Int32Array(s.length).fill(-1);
  const subs = new Int32Array(s.length + 1);
  const stack: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    subs[i + 1] = subs[i]! + (c === '`' || (c === '$' && s[i + 1] === '(') ? 1 : 0);
    if (c === '(') stack.push(i);
    else if (c === ')' && stack.length > 0) close[stack.pop()!] = i;
  }
  return { close, subs };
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

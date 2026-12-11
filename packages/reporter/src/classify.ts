// Which tool calls reach outside the working copy, and the short form of each that goes into the record (docs/design.md, "Your own
// sessions on the record"). Pure: it reads no file, no environment and no clock.
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { REPORTED_FILE_PATH_MAX, REPORTED_REPO_PATTERN, REPORTED_TEXT_MAX, redact, type ReportedKind } from '@dulystaff/contract';
import { PLANS_DIR, SUBSTITUTION_DEPTH_MAX, TEMP_DIRS } from './constants.ts';

export interface Outward { kind: ReportedKind; command: string; target: string | null }

// The fixed lists. A simple command counts when its first words are one of these, after shell keywords, wrappers and git's global
// options, so text further on (a commit message, an echo, a grep pattern) never counts.
const COMMANDS: readonly (readonly [string, ReportedKind])[] = [
  ['git push', 'push'],
  ['gh pr create', 'pr_open'],
  ['gh pr merge', 'pr_merge'],
  ['gh pr comment', 'pr_comment'], ['gh pr review', 'pr_comment'],
  ['gh issue create', 'issue_open'],
  ['gh issue comment', 'issue_comment'],
  ...['pr close', 'pr edit', 'pr reopen', 'pr ready', 'issue close', 'issue edit', 'issue reopen', 'issue delete', 'issue transfer', 'repo create',
    'repo delete', 'repo edit', 'workflow run'].map((c) => [`gh ${c}`, 'api_write'] as const),
  ...['npm publish', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'vercel deploy', 'vercel --prod', 'netlify deploy', 'wrangler deploy',
    'wrangler pages deploy', 'fly deploy', 'flyctl deploy', 'firebase deploy', 'docker push', 'kubectl apply', 'terraform apply', 'gh release create',
  ].map((c) => [c, 'deploy'] as const),
];
const RULES = COMMANDS.map(([c, kind]) => ({ words: c.split(' '), kind }));
const TARGETED = new Set<ReportedKind>(['pr_merge', 'pr_comment', 'issue_comment']); // the kinds that name their PR or issue
const MESSAGE_START = /^(?:[Ss]end|[Pp]ost|[Rr]eply|[Ff]orward|[Pp]ublish)(?![a-z])/; // a verb, not the start of a word such as postgres
const MESSAGE_TOOLS = new Set(['create_comment', 'add_comment', 'create_message']);
// The flags whose value is free text, shown as [text]: a message, a body, a title, gh api's fields.
const TEXT_FLAGS = new Set(['-m', '--message', '-b', '--body', '--body-file', '-t', '--title', '-f', '-F', '--field', '--raw-field', '--input']);
const TEXT = '[text]';
const API_FIELDS = /^(?:-[fF]|--(?:raw-)?field|--input)/; // gh api's fields, which make it a POST unless a method is named
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{']);
const WRAPPERS = new Set(['npx', 'sudo', 'env', 'nohup', 'time']); // they run the command after them, past their own options
const NAME_VALUE = /^[A-Za-z_]\w*\+?=/;
// A PR or issue: its number, or its URL on GitHub.
const REF = /^(?:(\d{1,10})|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues)\/(\d{1,10})(?:[/?#]\S*)?)$/;
const REMOTE = /^(?:[\w.-]+@github\.com:|https:\/\/github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?$/;
const OPERATOR = /<<<|<<-|<<|&>>|&>|>>|>&|>\||<&|<>|<|>/y; // the redirects

export function classifyBash(command: string): Outward[] {
  return segments(command).map(classify).filter((o) => o !== null);
}

function classify(words: string[]): Outward | null {
  const w = commandWords(words);
  if (w[0] === 'gh' && w[1] === 'api') return apiWrites(w.slice(2)) ? { kind: 'api_write', command: shortForm(words), target: null } : null;
  const rule = RULES.find((r) => r.words.every((x, i) => w[i] === x));
  if (rule === undefined) return null;
  return { kind: rule.kind, command: shortForm(words), target: TARGETED.has(rule.kind) ? ref(w.slice(rule.words.length)) : null };
}

// The words from the command's name on: past shell keywords, wrappers and their options, and git's global options (-C <path>, -c <k=v>).
function commandWords(words: string[]): string[] {
  let i = 0;
  while (KEYWORDS.has(words[i] ?? '') || WRAPPERS.has(words[i] ?? '')) {
    const wrapper = WRAPPERS.has(words[i++]!);
    while (wrapper && (words[i]?.startsWith('-') || NAME_VALUE.test(words[i] ?? ''))) i++;
  }
  const w = words.slice(i);
  if (w[0] !== 'git') return w;
  let j = 1;
  while (w[j]?.startsWith('-')) j += w[j] === '-C' || w[j] === '-c' ? 2 : 1;
  return ['git', ...w.slice(j)];
}

// gh api is a GET, or a POST once it has a field, unless -X or --method names the method.
function apiWrites(args: string[]): boolean {
  let method: string | null = null;
  let fields = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-X' || a === '--method') method = args[++i] ?? '';
    else if (/^(?:-X|--method=)/.test(a)) method = a.replace(/^(?:-X=?|--method=)/, '');
    else if (API_FIELDS.test(a)) fields = true;
  }
  return method === null ? fields : method.toUpperCase() !== 'GET';
}

// The PR or issue a command names: the first number or GitHub URL that is not the value of a text flag.
function ref(args: string[]): string | null {
  for (const [i, a] of args.entries()) {
    const m = TEXT_FLAGS.has(args[i - 1] ?? '') ? null : REF.exec(a);
    if (m) return `#${m[1] ?? m[2]}`;
  }
  return null;
}

// A command's words as the record shows them. The values of text flags become [text]. A word that held a space, a quote, or a , ; or &
// gets its quotes back, since redact reads a quoted value whole and an unquoted one only up to those characters: so --token "abc def"
// hides both words. Then redact, then the cut.
export function shortForm(words: string[]): string {
  const shown = words.map((w, i) => {
    if (i > 0 && TEXT_FLAGS.has(words[i - 1]!)) return TEXT;
    const eq = w.indexOf('=');
    if (eq > 0 && TEXT_FLAGS.has(w.slice(0, eq))) return `${w.slice(0, eq + 1)}${TEXT}`;
    return quoted(w);
  });
  return short(shown.join(' '), REPORTED_TEXT_MAX);
}

// A setting's name stays outside its quotes, as in --token="abc def", which is where redact looks for it.
function quoted(w: string): string {
  if (w !== '' && !/[\s'",;&]/.test(w)) return w;
  const m = /^([\w.-]+=)([\s\S]*)$/.exec(w);
  return m ? m[1] + dq(m[2]!) : dq(w);
}
const dq = (s: string) => `"${s.replace(/["\\]/g, '\\$&')}"`;

// Redacted, then cut to n, never in half a character.
function short(text: string, n: number): string {
  const r = redact(text).slice(0, n);
  return /[\uD800-\uDBFF]$/.test(r) ? r.slice(0, -1) : r;
}

export function classifyWrite(filePath: string, root: string, skip: string[], home: string): Outward | null {
  const path = resolve(root, filePath);
  const inside = (dir: string) => { const r = relative(dir, path); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
  // An empty or relative entry (no scratchpad, say) would resolve against this process's folder, so only absolute ones count.
  if ([root, ...skip, ...TEMP_DIRS, join(home, PLANS_DIR)].some((d) => isAbsolute(d) && inside(d))) return null;
  const shown = isAbsolute(home) && inside(home) ? join('~', relative(home, path)) : path;
  // shortcut: the hook does not pass the tool name, so the short form names both; add it to the signature if the receipt must say which.
  return { kind: 'file_outside', command: short(`Write or Edit ${shown}`, REPORTED_TEXT_MAX), target: short(shown, REPORTED_FILE_PATH_MAX) };
}

export function classifyMcp(toolName: string): Outward | null {
  const parts = toolName.split('__');
  const last = parts.at(-1) ?? '';
  if (parts[0] !== 'mcp' || parts.length < 3 || !(MESSAGE_START.test(last) || MESSAGE_TOOLS.has(last))) return null;
  return { kind: 'message', command: short(toolName, REPORTED_TEXT_MAX), target: null };
}

export const countOf = (toolName: string): 'read' | 'edit' | 'other' =>
  ['Read', 'Glob', 'Grep'].includes(toolName) ? 'read' : ['Write', 'Edit'].includes(toolName) ? 'edit' : 'other';

// owner/name from an SSH (<user>@github.com:owner/name.git) or HTTPS (https://github.com/owner/name) remote; null for any other host.
export function repoFromRemote(url: string): string | null {
  const repo = REMOTE.exec(url.trim())?.[1];
  return repo !== undefined && REPORTED_REPO_PATTERN.test(repo) ? repo : null;
}

// The words of each simple command in a shell command line. It splits on && || ; | & ( ) and new lines outside quotes, honours single
// and double quotes and backslashes, skips heredoc bodies, and drops redirects and leading NAME=value words. A $( ) substitution stays
// in its word as written, and the commands in it are listed too, since the shell runs them.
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
        } else if (s[i] === '$' && s[i + 1] === '(') i = substitution(i);
        else add(s[i++]!);
      }
      i++;
    } else if (c === '$' && s[i + 1] === '(') {
      i = substitution(i);
    } else if (c === ' ' || c === '\t') {
      endWord();
      i++;
    } else if (c === '#' && st.word === null) {
      const e = s.indexOf('\n', i); // a comment, to the end of its line
      i = e < 0 ? s.length : e;
    } else if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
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

// The policy hook's checks on a shell command's text. A tokenizer splits the command into words as the shell does (quotes, backslashes,
// $( ) and backticks, here-documents), never a regular expression over the whole text, in one pass. A word that names a command, a path
// or `.git` is caught wherever it stands, also inside quotes, since `sh -c '...'` and git's own options run text as a command. The one
// thing skipped is a git commit's message that the shell does not expand: S2 found a trailer naming Claude denied every commit.
// These are a first line only. A command that builds a name or a path at run time (a variable, printf, a script file, a `cd` first)
// passes them. What holds is the sandbox, and for the runner's own git the workspace's hash check (Task 12).

interface Word { t: 'word'; text: string; expands: boolean; subs: Token[][] } // text: the word after quote removal; subs: its $( ) and `...`
interface Doc { t: 'doc'; end: string; tabs: boolean; quoted: boolean; body: string; ended: boolean } // a here-document
interface Op { t: 'op'; op: string }
type Token = Word | Doc | Op;

const OPS = ['&&', '||', ';;', '|&', '&>>', '&>', '<<<', '<<-', '<<', '>>', '<&', '>&', '<>', '>|', ';', '&', '|', '(', ')', '<', '>', '\n'];
const REDIRECTS = new Set(['&>>', '&>', '<<<', '>>', '<&', '>&', '<>', '>|', '<', '>']); // the word after one is a file, not an argument
const BREAK = ' \t\n;&|()<>'; // ends an unquoted word

function tokenize(s: string): Token[] {
  let i = 0;
  const sub = (w: Word, close: ')' | '`') => { w.subs.push(level(close)); };
  const dquote = (w: Word) => {
    while (i < s.length && s[i] !== '"') {
      const c = s[i]!;
      if (c === '\\' && '$`"\\\n'.includes(s[i + 1] ?? 'x')) {
        if (s[i + 1] !== '\n') w.text += s[i + 1];
        i += 2;
      } else if (c === '$' && s[i + 1] === '(') { i += 2; sub(w, ')'); }
      else if (c === '`') { i++; sub(w, '`'); }
      else { if (c === '$') w.expands = true; w.text += c; i++; }
    }
    i++;
  };
  // The delimiter after << or <<-: quoted in any part, the body is not expanded.
  const delimiter = (tabs: boolean): Doc | null => {
    while (s[i] === ' ' || s[i] === '\t') i++;
    let end = '', quoted = false;
    while (i < s.length && !BREAK.includes(s[i]!)) {
      const c = s[i]!;
      if (c === "'" || c === '"') {
        const e = s.indexOf(c, i + 1), stop = e < 0 ? s.length : e;
        end += s.slice(i + 1, stop);
        i = stop + 1;
        quoted = true;
      } else if (c === '\\') { end += s[i + 1] ?? ''; i += 2; quoted = true; }
      else { end += c; i++; }
    }
    return end === '' && !quoted ? null : { t: 'doc', end, tabs, quoted, body: '', ended: false };
  };
  // The bodies of the here-documents opened on the line just ended, in order, each to a line that is its delimiter alone. One with no
  // such line runs to the end and stays not ended, so it is never skipped: bash also ends one at `EOF)`, which this does not.
  const bodies = (docs: Doc[]) => {
    for (const d of docs)
      while (i < s.length && !d.ended) {
        const e = s.indexOf('\n', i);
        const line = s.slice(i, e < 0 ? s.length : e);
        i = e < 0 ? s.length : e + 1;
        if ((d.tabs ? line.replace(/^\t+/, '') : line) === d.end) d.ended = true;
        else d.body += `${line}\n`;
      }
  };
  // One level: the whole text, or a $( ) to its closing ) or a `...` to its closing backtick. Nesting recurses, so a command nested
  // tens of thousands deep throws, and the hook denies it.
  function level(stop: ')' | '`' | null): Token[] {
    const out: Token[] = [];
    const docs: Doc[] = [];
    let w: Word | null = null;
    let depth = 0; // ( ) inside this level, so only the matching ) closes a $(
    const word = (): Word => (w ??= { t: 'word', text: '', expands: false, subs: [] });
    const end = () => { if (w !== null) out.push(w); w = null; };
    while (i < s.length) {
      const c = s[i]!;
      if ((stop === '`' && c === '`') || (stop === ')' && c === ')' && depth === 0)) { i++; break; }
      if (c === '\\') {
        if (s[i + 1] !== '\n') word().text += s[i + 1] ?? ''; // a backslash and a new line join two lines
        i += 2;
      } else if (c === "'") {
        const e = s.indexOf("'", i + 1), at = e < 0 ? s.length : e;
        word().text += s.slice(i + 1, at);
        i = at + 1;
      } else if (c === '$' && s[i + 1] === "'") { // $'...': data, whose escapes this does not decode
        const cur = word();
        for (i += 2; i < s.length && s[i] !== "'"; i++) { if (s[i] === '\\') i++; cur.text += s[i] ?? ''; }
        i++;
      } else if (c === '"' || (c === '$' && s[i + 1] === '"')) { i += c === '$' ? 2 : 1; dquote(word()); }
      else if (c === '$' && s[i + 1] === '(') { i += 2; sub(word(), ')'); }
      else if (c === '`') { i++; sub(word(), '`'); }
      else if (c === ' ' || c === '\t') { end(); i++; }
      else if (BREAK.includes(c)) {
        end();
        const op = OPS.find((o) => s.startsWith(o, i))!;
        i += op.length;
        if (op === '<<' || op === '<<-') {
          const d = delimiter(op === '<<-');
          if (d !== null) { out.push(d); docs.push(d); }
          continue;
        }
        out.push({ t: 'op', op });
        if (op === '(') depth++;
        else if (op === ')') depth = Math.max(0, depth - 1);
        else if (op === '\n') bodies(docs.splice(0));
      } else {
        if (c === '$') word().expands = true;
        word().text += c;
        i++;
      }
    }
    end();
    return out;
  }
  return level(null);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const GIT_TAKES_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix']);
const CONFIG_READS = new Set(['--get', '--get-all', '--get-regexp', '--list', '-l']);
const base = (word: string) => word.slice(word.lastIndexOf('/') + 1);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SYNTAX = /[\s;&|()<>'"`$\\]/; // a word the shell would split or expand again
const isGit = (w: Word) => base(w.text).toLowerCase() === 'git';

// The subcommand of the git at args[k], in lower case (APFS finds git-CONFIG too), and where it stands.
function subcommandAt(args: Word[], k: number): { name: string; at: number } | null {
  for (k++; k < args.length; k++) {
    const a = args[k]!.text;
    if (GIT_TAKES_VALUE.has(a)) k++;
    else if (!a.startsWith('-')) return { name: a.toLowerCase(), at: k };
  }
  return null;
}

// $(cat <<'EOF' ... EOF), as Claude Code writes a commit message: it only prints its body.
const catDoc = (sub: Token[]): boolean => {
  const [c, d, ...rest] = sub.filter((t) => !(t.t === 'op' && t.op === '\n'));
  return rest.length === 0 && c?.t === 'word' && c.text === 'cat' && !c.expands && c.subs.length === 0 && d?.t === 'doc' && d.quoted && d.ended;
};
const unexpanded = (w: Word) => !w.expands && w.subs.every(catDoc);

interface Scan { words: string[]; gitConfig: boolean } // the words the shell may act on; whether it runs `git config` to write

function scan(tokens: Token[], into: Scan): Scan {
  let cmd: Token[] = [];
  for (const t of tokens) {
    if (t.t === 'op' && !REDIRECTS.has(t.op)) { simple(cmd, into); cmd = []; }
    else cmd.push(t);
  }
  simple(cmd, into);
  return into;
}

// One simple command. A here-document's body is read as commands too (`sh <<EOF`), but for a git commit's message.
function simple(cmd: Token[], into: Scan): void {
  const args = cmd.filter((t, k): t is Word => t.t === 'word' && cmd[k - 1]?.t !== 'op');
  const first = args.findIndex((a) => !ASSIGNMENT.test(a.text));
  const name = first < 0 ? '' : base(args[first]!.text).toLowerCase();
  // The first git word, also behind a wrapper such as env, command or nohup; a message is skipped only when git is the command itself.
  const at = args.findIndex(isGit);
  const git = at < 0 ? null : subcommandAt(args, at);
  const skip = new Set<Token>();
  if (git?.name === 'commit' && at === first) {
    for (let k = git.at + 1; k < args.length; k++) {
      const a = args[k]!.text;
      let message: Word | undefined;
      if (a === '--message' || /^-[A-Za-z]*m$/.test(a)) message = args[++k]; // the next word: -m x, -qm x
      else if (a.startsWith('--message=') || /^-[A-Za-z]*m./.test(a)) message = args[k]; // this word: --message=x, -mx
      if (message !== undefined && unexpanded(message)) skip.add(message);
    }
    for (const t of cmd) if (t.t === 'doc' && t.quoted && t.ended) skip.add(t);
  }
  if (git?.name === 'config' && !args.slice(git.at + 1).some((a) => CONFIG_READS.has(a.text))) into.gitConfig = true;
  // A string a shell runs is read as commands too: sh -c '...', bash -lc '...', eval ... . A chain of evals is passed over at once and
  // each word after it read once, as it is (without its $( ), which this level reads) or, with shell syntax in it, split again: reading the
  // rest again after each eval took time and memory in the square of the length.
  if (name === 'eval') {
    let k = first + 1;
    while (k < args.length && args[k]!.text === 'eval') k++;
    scan(args.slice(k).flatMap((a): Token[] => (SYNTAX.test(a.text) ? tokenize(a.text) : [{ ...a, subs: [] }])), into);
  }
  if (SHELLS.has(name)) {
    const c = args.findIndex((a, k) => k > first && /^-[A-Za-z]*c[A-Za-z]*$/.test(a.text));
    if (c >= 0 && c + 1 < args.length) scan(tokenize(args[c + 1]!.text), into);
  }
  for (const t of cmd) {
    if (skip.has(t)) continue;
    if (t.t === 'word') {
      into.words.push(t.text);
      for (const s of t.subs) scan(s, into);
    } else if (t.t === 'doc') scan(tokenize(t.body), into); // shortcut: a body inside a body is read once per level; fine for real commands
  }
}

const scanOf = (command: string): Scan => scan(tokenize(command), { words: [], gitConfig: false });
const SEPARATORS = /[\s;&|()<>`'"=:{},]+/;
const piecesOf = (s: Scan): string[] => s.words.flatMap((w) => w.split(SEPARATORS)).filter((p) => p !== '');

// Every name and path the command holds, outside a git commit's message: each word split at spaces, shell characters, = and :.
export const shellPieces = (command: string): string[] => piecesOf(scanOf(command));
// The same words before the split, so a quoted path with a space in it is there whole too.
export const shellWords = (command: string): string[] => scanOf(command).words;

// A piece that is claude, or a path to it, in any case (APFS ignores case), or the versioned binary.
export const runsClaude = (command: string): boolean =>
  shellPieces(command).some((p) => { const l = p.toLowerCase(); return base(l) === 'claude' || l.includes('/claude/versions/'); });

// A piece that is .git or a path through one, or `git config` that does not only read.
export function writesGitDir(command: string): boolean {
  const s = scanOf(command);
  return s.gitConfig || piecesOf(s).some((p) => p.toLowerCase().split('/').includes('.git'));
}

// The first word's base name, past any NAME=value before it: what the progress line shows for a shell command, never its arguments.
export function commandName(command: string): string {
  const first = tokenize(command).find((t): t is Word => t.t === 'word' && !ASSIGNMENT.test(t.text));
  return first === undefined ? '' : base(first.text);
}

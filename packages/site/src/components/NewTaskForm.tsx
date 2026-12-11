import { paths, type RepoView } from '@dulystaff/contract';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ApiError } from '../api';
import { agentName, percent } from '../format';
import { href, navigate } from '../routes';
import { useApp } from '../store';
import { Link } from './Link';
import { failed } from './Sheet';

// The console on Today, where the owner starts work: what to do, in which repo, and Start or Plan first. The task page takes over from there.
export function NewTaskForm() {
  const { api, today, reloadToday } = useApp();
  const name = agentName(today);
  const first = agentName(today, 'start'); // where the name starts a sentence
  const paused = today?.state.paused;
  const week = today?.state.planWeek;
  const [repos, setRepos] = useState<RepoView[]>();
  const [reposFailed, setReposFailed] = useState(false);
  const [repo, setRepo] = useState('');
  const [text, setText] = useState('');
  const [planFirst, setPlanFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  // One ID per task. A retry after a lost answer carries the same one, so the task cannot start twice; but only for the same
  // task: if the repo, the text or Plan first changed, the server would hand back the first task with the old text.
  const sent = useRef<{ id: string; same: string }>(undefined);
  const noteId = useId();

  const load = useCallback(() => {
    setReposFailed(false);
    api.repos().then(setRepos, () => setReposFailed(true));
  }, [api]);
  useEffect(load, [load]);

  if (!repos) {
    return reposFailed
      ? <p className="note" role="alert">Could not load the repos. <button type="button" className="btn" onClick={load}>Try again</button></p>
      : <p className="fine" role="status">Loading repos.</p>;
  }
  if (repos.length === 0) {
    // Before the App is made the control plane raises this notice (main.ts), and no repo can be listed.
    return today?.state.notices.some((n) => n.kind === 'github_missing')
      ? <p className="calm">{`${first} has no GitHub identity yet. `}<Link to={paths.githubApp}>{`Make ${name}'s GitHub App`}</Link>.</p>
      : <p className="calm">{`${first}'s GitHub account cannot write to any repo yet.`}</p>;
  }

  const chosen = repo || repos[0]!.fullName;
  const isPublic = repos.find((r) => r.fullName === chosen)?.private === false;
  const ask = `What should ${name} do?`;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const body = text.trim();
    if (!body) return setProblem(`Say what ${name} should do.`);
    setBusy(true);
    setProblem(undefined);
    const mode = planFirst ? 'plan_first' : 'start';
    const same = JSON.stringify([chosen, body, mode]);
    if (sent.current?.same !== same) sent.current = { id: crypto.randomUUID(), same };
    try {
      const task = await api.createTask({ repo: chosen, text: body, mode, requestId: sent.current.id });
      sent.current = undefined;
      setText('');
      setPlanFirst(false);
      navigate(href.task(task.id));
    } catch (err) {
      // A refusal means nothing started. With no answer, or a server error, it may have: the retry says so, and is safe.
      const refused = err instanceof ApiError && ['refused', 'signed-out', 'access'].includes(err.kind);
      if (refused) void reloadToday(); // a 423 or a 401 changes what the whole site shows
      setProblem(refused ? failed(err, 'The task was not started.') : `${first} did not answer. Try again; the task will not start twice.`);
    }
    setBusy(false);
  }

  // On a computer Enter sends, as in a chat, and Shift+Enter adds a line. A phone's keyboard has no Shift+Enter, so on a touch
  // screen Return adds a line and Start sends. Cmd+Enter and Ctrl+Enter send everywhere. No matchMedia counts as a fine pointer.
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  // An input method's Enter picks a word and never sends: Safari reports that Enter with isComposing false, so its keyCode 229
  // counts too. Enter submits the form, so Start's rules hold for it.
  function enter(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (!e.metaKey && !e.ctrlKey && (e.shiftKey || touch)) return;
    e.preventDefault();
    const form = e.currentTarget.form!;
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.querySelector<HTMLButtonElement>('button[type=submit]')!.click(); // Safari before 16 has no requestSubmit
  }

  return (
    <form className="console" onSubmit={(e) => void submit(e)}>
      <label className="c-ask">
        {ask}
        <textarea name="text" rows={4} required value={text} onChange={(e) => setText(e.target.value)} onKeyDown={enter} enterKeyHint={touch ? 'enter' : undefined} aria-describedby={isPublic ? noteId : undefined} />
      </label>
      {isPublic && <p className="fine" id={noteId}>{`${chosen} is public. What you write here becomes a public issue.`}</p>}
      <label className="c-repo">
        <span className="lbl">Repo</span>
        <select name="repo" value={chosen} onChange={(e) => setRepo(e.target.value)} aria-describedby={isPublic ? noteId : undefined}>
          {repos.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
        </select>
      </label>
      <label className="check"><input type="checkbox" checked={planFirst} onChange={(e) => setPlanFirst(e.target.checked)} />Plan first, ask me before starting</label>
      {/* aria-disabled, not disabled: a disabled button drops keyboard focus. submit ignores a press while busy. */}
      <button type="submit" className="btn pri" aria-disabled={busy || undefined}>{paused ? 'Add to queue' : 'Start'}</button>
      <p className="fine">Without "Plan first", work starts at once and runs until the first step that needs you. Stop is on the task page.</p>
      {paused && <p className="fine">Paused. A new task waits in the queue and starts when you resume.</p>}
      {problem && <p className="note" role="alert">{problem}</p>}
      {week && <p className="fine">{`Runs on your Claude plan. This week: ${percent(week.used)} used, pace ${percent(week.pace)}.`}</p>}
    </form>
  );
}

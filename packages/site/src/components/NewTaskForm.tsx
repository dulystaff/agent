import type { RepoView } from '@dulystaff/contract';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api';
import { href, navigate } from '../routes';
import { useApp } from '../store';
import { failed } from './Sheet';

// Where the owner starts work. `roomy` is the New task page: a text area, and the repo on its own line. On Today it is one line.
export function NewTaskForm({ roomy }: { roomy?: boolean }) {
  const { api, today, reloadToday } = useApp();
  const name = today?.state.agentName ?? 'Otto';
  const paused = today?.state.paused;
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
  if (repos.length === 0) return <p className="calm">{`${name}'s GitHub account cannot write to any repo yet.`}</p>;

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
      setProblem(refused ? failed(err, 'The task was not started.') : `${name} did not answer. Try again; the task will not start twice.`);
    }
    setBusy(false);
  }

  const field = (
    <label className={roomy ? 'c-wide' : undefined}>
      <span className="vh">{ask}</span>
      {roomy
        ? <textarea name="text" rows={5} required placeholder={ask} value={text} onChange={(e) => setText(e.target.value)} />
        : <input type="text" name="text" required autoComplete="off" placeholder={ask} value={text} onChange={(e) => setText(e.target.value)} />}
    </label>
  );
  const check = (
    <label className="check"><input type="checkbox" checked={planFirst} onChange={(e) => setPlanFirst(e.target.checked)} />Plan first, ask me before starting</label>
  );
  const button = <button type="submit" className="btn pri" disabled={busy}>{paused ? 'Add to queue' : 'Start'}</button>;

  return (
    <form className={roomy ? 'composer roomy' : 'composer'} onSubmit={(e) => void submit(e)}>
      <label className="c-repo">
        <span className="lbl">{roomy ? 'Repo' : 'New task in'}</span>
        <select name="repo" value={chosen} onChange={(e) => setRepo(e.target.value)} aria-describedby={isPublic ? noteId : undefined}>
          {repos.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
        </select>
      </label>
      {roomy ? <>{field}{check}{button}</> : <>{field}{button}{check}</>}
      {isPublic && <p className="fine" id={noteId}>{`${chosen} is public. What you write here becomes a public issue.`}</p>}
      {paused && <p className="fine">Paused. A new task waits in the queue and starts when you resume.</p>}
      {problem && <p className="note" role="alert">{problem}</p>}
    </form>
  );
}

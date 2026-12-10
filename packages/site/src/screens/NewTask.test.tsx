import type { StartTaskRequest } from '@dulystaff/contract';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { renderWithApp } from '../test/render';
import { NewTask } from './NewTask';

const createCalls = (api: { calls: { name: string; args: unknown[] }[] }) => api.calls.filter((c) => c.name === 'createTask').map((c) => c.args[0] as { repo: string; text: string; mode: string; requestId: string });
const textBox = () => screen.findByLabelText('What should Otto do?');

it('is a page with a title and a roomy text box', async () => {
  const { container } = renderWithApp(<NewTask />);
  expect(screen.getByRole('heading', { level: 1, name: 'New task' })).toBeTruthy();
  expect((await textBox()).tagName).toBe('TEXTAREA');
  expect(container.querySelector('main.page.narrow form.composer.roomy')).toBeTruthy();
  expect(screen.getByText('Without "Plan first", work starts at once and runs until the first step that needs you. Stop is on the task page.')).toBeTruthy();
});
it('lists the repos and sends start, or plan_first when Plan first is ticked', async () => {
  const { api } = renderWithApp(<NewTask />);
  fireEvent.change(await textBox(), { target: { value: 'Fix the crash on empty config' } });
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['alex/larch-site', 'alex/larch-shop']);
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } });
  fireEvent.click(screen.getByLabelText('Plan first, ask me before starting'));
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-shop', text: 'Fix the crash on empty config', mode: 'plan_first' }));
});
it('sends start when Plan first is not ticked, to the first repo, with the text trimmed', async () => {
  const { api } = renderWithApp(<NewTask />);
  fireEvent.change(await textBox(), { target: { value: '  Fix it  ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-site', text: 'Fix it', mode: 'start' }));
});
it('blank text sends nothing, and says so', async () => {
  const { api } = renderWithApp(<NewTask />);
  await textBox();
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Say what Otto should do.');
  expect(createCalls(api)).toHaveLength(0);
});
it('a public repo says the text becomes a public issue', async () => {
  renderWithApp(<NewTask />);
  fireEvent.change(await screen.findByLabelText('Repo'), { target: { value: 'alex/larch-site' } });
  const note = screen.getByText('alex/larch-site is public. What you write here becomes a public issue.');
  expect(screen.getByLabelText('Repo').getAttribute('aria-describedby')).toBe(note.id); // read out with the menu
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } });
  expect(screen.queryByText(/is public/)).toBeNull(); // a private repo says nothing
  expect(screen.getByLabelText('Repo').getAttribute('aria-describedby')).toBeNull();
});
it('Start is disabled while it sends, and a retry reuses the request ID', async () => {
  let n = 0;
  const createTask = vi.fn((_body: StartTaskRequest) => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.task15.task)));
  renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(screen.getByRole('button', { name: 'Start' }).hasAttribute('disabled')).toBe(true);
  const said = await screen.findByText('Otto did not answer. Try again; the task will not start twice.');
  expect(said.getAttribute('role')).toBe('alert');
  expect(screen.getByRole('button', { name: 'Start' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).toBe(createTask.mock.calls[0]![0].requestId);
  expect(createTask.mock.calls[0]![0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  await waitFor(() => expect(location.pathname).toBe(`/tasks/${fixtures.task15.task.id}`));
  expect(screen.queryByText(/did not answer/)).toBeNull();
});
it('a second tap while it sends sends nothing more', async () => {
  let finish!: () => void;
  const createTask = vi.fn((_body: StartTaskRequest) => new Promise<typeof fixtures.task15.task>((r) => (finish = () => r(fixtures.task15.task))));
  renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.submit(screen.getByRole('button', { name: 'Start' }).closest('form')!);
  fireEvent.submit(screen.getByRole('button', { name: 'Start' }).closest('form')!); // Enter in the box submits too
  finish();
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
  expect(createTask).toHaveBeenCalledTimes(1);
});
it('the next task after a success has a new request ID, even with the same words', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.resolve(fixtures.task15.task));
  renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'One' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((screen.getByLabelText('What should Otto do?') as HTMLTextAreaElement).value).toBe('')); // sent, so cleared
  fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: 'One' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).not.toBe(createTask.mock.calls[0]![0].requestId);
});
// A retry after "did not answer" is the same task only if nothing changed. Otherwise the server would hand back the first task, with the old text.
async function failOnceThenEdit(edit: () => void) {
  let n = 0;
  const createTask = vi.fn((_body: StartTaskRequest) => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.task15.task)));
  renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await screen.findByText('Otto did not answer. Try again; the task will not start twice.');
  edit();
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  return createTask.mock.calls.map((c) => c[0]);
}
it.each([
  ['the text', () => fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: 'Fix it, and add a test' } })],
  ['the repo', () => fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } })],
  ['Plan first', () => fireEvent.click(screen.getByLabelText('Plan first, ask me before starting'))],
] as const)('a retry after %s changed is a new task, with a new request ID', async (_what, edit) => {
  const [first, second] = await failOnceThenEdit(edit);
  expect(second!.requestId).not.toBe(first!.requestId);
});
it('a retry that changes only the spaces around the text is the same task', async () => {
  const [first, second] = await failOnceThenEdit(() => fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: '  Fix it ' } }));
  expect(second!.requestId).toBe(first!.requestId);
  expect(second!.text).toBe('Fix it');
});
it('a retry that changes nothing keeps the request ID', async () => {
  const [first, second] = await failOnceThenEdit(() => {});
  expect(second).toEqual(first);
});
it('changing a field and changing it back is the same task', async () => {
  const [first, second] = await failOnceThenEdit(() => {
    const box = screen.getByLabelText('What should Otto do?');
    fireEvent.change(box, { target: { value: 'Something else' } });
    fireEvent.change(box, { target: { value: 'Fix it' } });
  });
  expect(second!.requestId).toBe(first!.requestId);
});
it('keeps the text, and says the task was not started, when the site refuses', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.reject(new ApiError('refused', 423)));
  const { api } = renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(await screen.findByText('The site is locked down. The task was not started.')).toBeTruthy();
  await waitFor(() => expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(2)); // a 423 changes what the whole site shows
  expect((screen.getByLabelText('What should Otto do?') as HTMLTextAreaElement).value).toBe('Fix it');
  expect(location.pathname).toBe('/');
});
it('a server error keeps the request ID, because the task may have started', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.reject(new ApiError('server', 500)));
  renderWithApp(<NewTask />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(await screen.findByText('Otto did not answer. Try again; the task will not start twice.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).toBe(createTask.mock.calls[0]![0].requestId);
});
it('uses the agent name from Today', async () => {
  const state = { ...fixtures.today.state, agentName: 'Tilly' };
  renderWithApp(<NewTask />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state }) }) });
  expect(await screen.findByLabelText('What should Tilly do?')).toBeTruthy();
});
it('no repos: says the account cannot write to any', async () => {
  renderWithApp(<NewTask />, { api: fakeApi({ repos: async () => [] }) });
  expect(await screen.findByText("Otto's GitHub account cannot write to any repo yet.")).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
});
it('repos that fail to load say so, and can be loaded again', async () => {
  let n = 0;
  const repos = vi.fn(() => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.repos)));
  renderWithApp(<NewTask />, { api: fakeApi({ repos }) });
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the repos.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await textBox()).toBeTruthy();
  expect(repos).toHaveBeenCalledTimes(2);
});
it('shows the plan week', async () => {
  renderWithApp(<NewTask />);
  expect(await screen.findByText('Runs on your Claude plan. This week: 31% used, pace 34%.')).toBeTruthy();
});
it('says nothing about the plan week until the runner has reported it', async () => {
  renderWithApp(<NewTask />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: { ...fixtures.today.state, planWeek: null } }) }) });
  await textBox();
  await waitFor(() => expect(screen.queryByText(/Runs on your Claude plan/)).toBeNull());
});
it('paused: the button says Add to queue and the form says why', async () => {
  const { api } = renderWithApp(<NewTask />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state: fixtures.statePaused }) }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Add to queue' }));
  expect(screen.getByText('Paused. A new task waits in the queue and starts when you resume.')).toBeTruthy();
  await waitFor(() => expect(createCalls(api)).toHaveLength(1)); // it sends as before: the server queues it
});

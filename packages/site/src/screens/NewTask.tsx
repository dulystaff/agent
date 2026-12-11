// New task: where the owner tells the agent what to do. The task page takes over from here.
import { NewTaskForm } from '../components/NewTaskForm';
import { percent } from '../format';
import { useApp } from '../store';

export function NewTask() {
  const week = useApp().today?.state.planWeek;
  return (
    <main className="page narrow">
      <div className="col">
        <h1>New task</h1>
        <NewTaskForm roomy />
        <p className="fine">Without "Plan first", work starts at once and runs until the first step that needs you. Stop is on the task page.</p>
        {week && <p className="fine">{`Runs on your Claude plan. This week: ${percent(week.used)} used, pace ${percent(week.pace)}.`}</p>}
      </div>
    </main>
  );
}

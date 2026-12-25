import { Project, Task } from "../backend/types";
import { addDays } from "../dates";
import { shortDate, today } from "../display";
import { useModel } from "../model";

/** A titled card of work-item rows for Home and Overview; a row opens its item, and a right-click its menu. */
export function TaskListCard({ title, tasks, empty, projects }: { title: string; tasks: Task[]; empty: string; projects: Project[] }) {
  const openTask = useModel((state) => state.openTask);
  const present = useModel((state) => state.present);
  const keyOf = (id: string) => projects.find((p) => p.id === id)?.key ?? "";
  return (
    <section className="summary-card" aria-label={title}>
      <h3>
        {title} <span className="lane-count">{tasks.length}</span>
      </h3>
      {tasks.map((task) => (
        <button
          key={task.id}
          className="summary-row"
          onClick={() => openTask(task)}
          onContextMenu={(event) => {
            event.preventDefault();
            present({ kind: "taskMenu", taskId: task.id, x: event.clientX, y: event.clientY });
          }}
        >
          <span className="card-id">
            {keyOf(task.project_id)}-{task.number}
          </span>
          <span className="list-title">{task.title}</span>
          {task.due_date && <span className={`chip due-chip${task.status !== "done" && task.due_date < today() ? " overdue" : ""}`}>{shortDate(task.due_date)}</span>}
        </button>
      ))}
      {tasks.length === 0 && <div className="empty">{empty}</div>}
    </section>
  );
}

export function ProgressBar({ done, total }: { done: number; total: number }) {
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <div style={{ width: total ? `${(done / total) * 100}%` : 0 }} />
    </div>
  );
}

export const percent = (done: number, total: number) => `${total ? Math.round((done / total) * 100) : 0}%`;

/** `YYYY-MM-DD` `days` from today. */
export const dayFromToday = (days: number) => addDays(today(), days);

import { Lane, Project, Task } from "../backend/types";

/** The work items as rows, grouped by lane in board order. */
export function ListView({ project, lanes, tasks, selectedId, onSelect }: { project: Project; lanes: Lane[]; tasks: Task[]; selectedId: string | null; onSelect(task: Task): void }) {
  return (
    <div className="list">
      {lanes.map((lane) => {
        const rows = tasks.filter((task) => task.lane_id === lane.id).sort((a, b) => a.sort_order - b.sort_order);
        return (
          <section key={lane.id} className="list-group" aria-label={lane.name}>
            <header className="list-header">
              <span className={`state state-${lane.status}`} />
              {lane.name}
              <span className="lane-count">{rows.length}</span>
            </header>
            {rows.map((task) => (
              <button key={task.id} className={`list-row${task.id === selectedId ? " selected" : ""}`} onClick={() => onSelect(task)}>
                <span className="card-id">
                  {project.key}-{task.number}
                </span>
                <span className="list-title">{task.title}</span>
                <span className={`chip kind-${task.kind}`}>{task.kind}</span>
                {task.priority !== "none" && <span className={`chip priority-${task.priority}`}>{task.priority}</span>}
              </button>
            ))}
          </section>
        );
      })}
    </div>
  );
}

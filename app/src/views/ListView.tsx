import { Label, Lane, Module, Project, Task } from "../backend/types";
import { TaskChips } from "../components/TaskChips";
import { Display } from "../display";

interface ListProps {
  project: Project;
  lanes: Lane[];
  tasks: Task[];
  labels: Label[];
  modules: Module[];
  display: Display;
  selectedId: string | null;
  onSelect(task: Task): void;
  onMenu(task: Task, x: number, y: number): void;
}

/** The work items as rows, grouped by lane in board order. */
export function ListView({ project, lanes, tasks, labels, modules, display, selectedId, onSelect, onMenu }: ListProps) {
  return (
    <div className={`list density-${display.density}`}>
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
              <button key={task.id} className={`list-row${task.id === selectedId ? " selected" : ""}`} onClick={() => onSelect(task)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onMenu(task, event.clientX, event.clientY);
                }}
              >
                <span className="card-id">
                  {project.key}-{task.number}
                </span>
                <span className="list-title">{task.title}</span>
                <span className="list-chips">
                  <TaskChips task={task} labels={labels} modules={modules} display={display} />
                </span>
              </button>
            ))}
          </section>
        );
      })}
    </div>
  );
}

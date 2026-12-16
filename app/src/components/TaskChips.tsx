import { Label, Module, Task } from "../backend/types";
import { Display, shortDate, today } from "../display";

/** The property chips under a card's title and at the end of a list row, as the Display menu chooses. */
export function TaskChips({ task, labels, modules, display, blocked }: { task: Task; labels: Label[]; modules: Module[]; display: Display; blocked?: boolean }) {
  const { fields } = display;
  const own = labels.filter((label) => task.label_ids.includes(label.id));
  const module = modules.find((m) => m.id === task.module_id);
  const overdue = task.due_date !== null && task.status !== "done" && task.due_date < today();
  return (
    <>
      <span className={`chip kind-${task.kind}`}>{task.kind}</span>
      {blocked && (
        <span className="chip blocked-chip" title="An unfinished work item blocks it">
          Blocked
        </span>
      )}
      {fields.priority && task.priority !== "none" && <span className={`chip priority-${task.priority}`}>{task.priority}</span>}
      {fields.labels &&
        (own.length > 2 ? (
          <span className="chip" title={own.map((label) => label.name).join(", ")}>
            {own.length} labels
          </span>
        ) : (
          own.map((label) => (
            <span key={label.id} className={`chip label-chip on color-${label.color}`}>
              {label.name}
            </span>
          ))
        ))}
      {fields.module && module && <span className="chip module-chip">{module.name}</span>}
      {fields.due && task.due_date && (
        <span className={`chip due-chip${overdue ? " overdue" : ""}`} title={overdue ? "Overdue" : "Due"}>
          {shortDate(task.due_date)}
        </span>
      )}
      {fields.agent && task.agent && task.agent_session && task.agent_session !== "idle" && (
        <span className={`chip agent-chip agent-${task.agent_session}`} title={`${task.agent} is ${task.agent_session === "blocked" ? "blocked on" : "working on"} it`}>
          {task.agent}
        </span>
      )}
    </>
  );
}

import { useEffect, useRef } from "react";
import { Priority, TaskKind } from "../backend/types";
import { useModel } from "../model";
import { MOD } from "../platform";

const PRIORITIES: Priority[] = ["urgent", "high", "medium", "low", "none"];
const KINDS: { kind: TaskKind; label: string }[] = [
  { kind: "task", label: "Task" },
  { kind: "bug", label: "Bug" },
  { kind: "feature", label: "Feature" },
  { kind: "improvement", label: "Improvement" },
];

/**
 * A work item's right-click menu: open, rename, copy its ID, move (and mark done), priority, type,
 * labels, release, pin, archive, delete.
 */
export function TaskMenu({ taskId, x, y }: { taskId: string; x: number; y: number }) {
  const { tasks, lanes, labels, projects, pins, select, moveTask, editTask, setTaskLabels, renameTask, markDone, releaseTask, archiveTask, deleteTask, pinItem, unpinItem, present } = useModel();
  const root = useRef<HTMLDivElement>(null);
  const task = tasks.find((each) => each.id === taskId);

  useEffect(() => {
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !root.current?.contains(event.target as Node)) present(null);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [present]);

  if (!task) return null;
  const key = projects.find((p) => p.id === task.project_id)?.key ?? "";
  const held = task.agent_session === "working" || task.agent_session === "blocked";
  const run = (work: () => unknown) => () => {
    present(null);
    work();
  };
  // Kept inside the window: a menu near the right or bottom edge opens toward the middle.
  const style = { left: Math.min(x, window.innerWidth - 230), top: Math.max(8, Math.min(y, window.innerHeight - 420)) };
  const done = lanes.find((lane) => lane.status === "done");

  return (
    <div ref={root} className="menu-list context-menu" role="menu" aria-label={`${key}-${task.number} actions`} style={style}>
      <button role="menuitem" className="menu-item" onClick={run(() => select(task.id))}>
        <span className="menu-check" />
        Open
      </button>
      <button role="menuitem" className="menu-item" onClick={run(() => renameTask(task))}>
        <span className="menu-check" />
        Rename…
      </button>
      <button role="menuitem" className="menu-item" onClick={run(() => navigator.clipboard.writeText(`${key}-${task.number}`))}>
        <span className="menu-check" />
        Copy ID
      </button>
      <div className="menu-separator" role="separator" />
      <div className="menu-heading">Move to</div>
      {lanes.map((lane) => (
        <button key={lane.id} role="menuitemradio" aria-checked={task.lane_id === lane.id} className="menu-item" onClick={run(() => moveTask(task.id, lane.id, 0))}>
          <span className="menu-check">{task.lane_id === lane.id ? "✓" : ""}</span>
          {lane.name}
        </button>
      ))}
      {done && (
        <button role="menuitem" className="menu-item" disabled={task.lane_id === done.id} onClick={run(() => markDone(task.id))}>
          <span className="menu-check" />
          Mark done
          <span className="menu-shortcut">{MOD}Enter</span>
        </button>
      )}
      <div className="menu-separator" role="separator" />
      <div className="menu-heading">Priority</div>
      {PRIORITIES.map((priority) => (
        <button key={priority} role="menuitemradio" aria-checked={task.priority === priority} className="menu-item" onClick={run(() => editTask(task.id, { priority }))}>
          <span className="menu-check">{task.priority === priority ? "✓" : ""}</span>
          {priority === "none" ? "No priority" : priority[0].toUpperCase() + priority.slice(1)}
        </button>
      ))}
      <div className="menu-separator" role="separator" />
      <div className="menu-heading">Type</div>
      {KINDS.map(({ kind, label }) => (
        <button key={kind} role="menuitemradio" aria-checked={task.kind === kind} className="menu-item" onClick={run(() => editTask(task.id, { kind }))}>
          <span className="menu-check">{task.kind === kind ? "✓" : ""}</span>
          {label}
        </button>
      ))}
      {labels.length > 0 && task.project_id === labels[0].project_id && (
        <>
          <div className="menu-separator" role="separator" />
          <div className="menu-heading">Labels</div>
          {labels.map((label) => {
            const on = task.label_ids.includes(label.id);
            return (
              <button
                key={label.id}
                role="menuitemcheckbox"
                aria-checked={on}
                className="menu-item"
                onClick={run(() => setTaskLabels(task, on ? task.label_ids.filter((id) => id !== label.id) : [...task.label_ids, label.id]))}
              >
                <span className="menu-check">{on ? "✓" : ""}</span>
                <span className={`swatch color-${label.color}`} />
                {label.name}
              </button>
            );
          })}
        </>
      )}
      <div className="menu-separator" role="separator" />
      {held && (
        <button role="menuitem" className="menu-item" onClick={run(() => releaseTask(task))}>
          <span className="menu-check" />
          Release from {task.agent}
        </button>
      )}
      {pins.some((pin) => pin.kind === "task" && pin.item_id === task.id) ? (
        <button role="menuitem" className="menu-item" onClick={run(() => unpinItem("task", task.id))}>
          <span className="menu-check" />
          Unpin
        </button>
      ) : (
        <button role="menuitem" className="menu-item" onClick={run(() => pinItem("task", task.id))}>
          <span className="menu-check" />
          Pin to sidebar
        </button>
      )}
      <button role="menuitem" className="menu-item" onClick={run(() => present({ kind: "editTask", taskId: task.id }))}>
        <span className="menu-check" />
        Edit…
      </button>
      <button role="menuitem" className="menu-item" onClick={run(() => archiveTask(task.id))}>
        <span className="menu-check" />
        Archive
      </button>
      <button role="menuitem" className="menu-item destructive" onClick={() => deleteTask(task)}>
        <span className="menu-check" />
        Delete…
      </button>
    </div>
  );
}

import { useEffect, useRef } from "react";
import { Priority } from "../backend/types";
import { useModel } from "../model";

const PRIORITIES: Priority[] = ["urgent", "high", "medium", "low", "none"];

/** A work item's right-click menu: open, copy its ID, move, priority, release, archive, delete. */
export function TaskMenu({ taskId, x, y }: { taskId: string; x: number; y: number }) {
  const { tasks, lanes, projects, pins, select, moveTask, editTask, releaseTask, archiveTask, deleteTask, pinItem, unpinItem, present } = useModel();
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
  const style = { left: Math.min(x, window.innerWidth - 230), top: Math.min(y, window.innerHeight - 420) };

  return (
    <div ref={root} className="menu-list context-menu" role="menu" aria-label={`${key}-${task.number} actions`} style={style}>
      <button role="menuitem" className="menu-item" onClick={run(() => select(task.id))}>
        <span className="menu-check" />
        Open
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
      <div className="menu-separator" role="separator" />
      <div className="menu-heading">Priority</div>
      {PRIORITIES.map((priority) => (
        <button key={priority} role="menuitemradio" aria-checked={task.priority === priority} className="menu-item" onClick={run(() => editTask(task.id, { priority }))}>
          <span className="menu-check">{task.priority === priority ? "✓" : ""}</span>
          {priority === "none" ? "No priority" : priority[0].toUpperCase() + priority.slice(1)}
        </button>
      ))}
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

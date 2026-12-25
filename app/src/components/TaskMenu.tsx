import { useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { Label, Lane, Pin, Priority, TaskKind } from "../backend/types";
import { commandShortcut } from "../commands";
import { backend, useModel } from "../model";
import { ADD_LINK } from "./Links";
import { useDismiss, useMenuKeys, usePlaceInside } from "./Menu";

const PRIORITIES: Priority[] = ["urgent", "high", "medium", "low", "none"];
const KINDS: { kind: TaskKind; label: string }[] = [
  { kind: "task", label: "Task" },
  { kind: "bug", label: "Bug" },
  { kind: "feature", label: "Feature" },
  { kind: "improvement", label: "Improvement" },
];

/** The command table's key for an item, at the right. It works on the selected work item. */
function Keys({ of }: { of: string }) {
  const keys = commandShortcut(of);
  return keys && <span className="menu-shortcut">{keys}</span>;
}

/**
 * A work item's right-click menu, on its card, row, or a Home or Overview row: open, rename, edit,
 * copy its ID, add a link, move (and mark done), priority, type, labels, release, pin, archive, delete.
 */
export function TaskMenu({ taskId, x, y }: { taskId: string; x: number; y: number }) {
  const model = useModel();
  const { home, projects, openTask, select, moveTask, editTask, setTaskLabels, renameTask, releaseTask, archiveTask, deleteTask, pinItem, unpinItem, present } = model;
  const root = useRef<HTMLDivElement>(null);
  const task = (home ? model.everything : model.tasks).find((each) => each.id === taskId);
  const projectId = task?.project_id;

  // On Home the item's project isn't loaded: its lanes, labels and pins are read for the menu.
  const [elsewhere, setElsewhere] = useState<{ lanes: Lane[]; labels: Label[]; pins: Pin[] } | null>(null);
  useEffect(() => {
    if (!home || !projectId) return;
    let current = true;
    Promise.all([backend.lanes(projectId), backend.labels(projectId), backend.pins(projectId)]).then(
      ([lanes, labels, pins]) => current && setElsewhere({ lanes, labels, pins }),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [home, projectId]);
  const { lanes, labels, pins } = home ? (elsewhere ?? { lanes: [], labels: [], pins: [] }) : model;
  const ready = Boolean(task) && (!home || elsewhere !== null);

  useDismiss(true, root, () => present(null));
  useMenuKeys(ready, root);
  const style = usePlaceInside(ready, root, x, y);

  if (!task || !ready) return null;
  const key = projects.find((p) => p.id === task.project_id)?.key ?? "";
  const held = task.agent_session === "working" || task.agent_session === "blocked";
  const run = (work: () => unknown) => () => {
    present(null);
    work();
  };
  const onBoard = !home && model.view === "board";
  /** For what works in the item's panel or on its loaded project: opens the item first. */
  const opened = (work: () => unknown) =>
    run(async () => {
      if (onBoard) select(task.id);
      else await openTask(task);
      work();
    });
  const done = lanes.find((lane) => lane.status === "done");
  const copy = (
    <button role="menuitem" className="menu-item" onClick={run(() => copyText(`${key}-${task.number}`))}>
      <span className="menu-check" />
      Copy ID
      <Keys of="copy-id" />
    </button>
  );
  if (!model.may("edit", task.project_id)) {
    return (
      <div ref={root} className="menu-list context-menu" role="menu" aria-label={`${key}-${task.number} actions`} style={style}>
        <button role="menuitem" className="menu-item" onClick={opened(() => undefined)}>
          <span className="menu-check" />
          Open
        </button>
        {copy}
      </div>
    );
  }

  return (
    <div ref={root} className="menu-list context-menu" role="menu" aria-label={`${key}-${task.number} actions`} style={style}>
      <button role="menuitem" className="menu-item" onClick={opened(() => undefined)}>
        <span className="menu-check" />
        Open
      </button>
      <button role="menuitem" className="menu-item" onClick={run(() => renameTask(task))}>
        <span className="menu-check" />
        Rename…
        <Keys of="rename-task" />
      </button>
      <button role="menuitem" className="menu-item" onClick={opened(() => useModel.getState().present({ kind: "editTask", taskId: task.id }))}>
        <span className="menu-check" />
        Edit…
        <Keys of="open-task" />
      </button>
      {copy}
      {/* The panel opens its form once it shows. */}
      <button role="menuitem" className="menu-item" onClick={opened(() => window.setTimeout(() => window.dispatchEvent(new Event(ADD_LINK))))}>
        <span className="menu-check" />
        Add link…
        <Keys of="add-link" />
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
        <button role="menuitem" className="menu-item" disabled={task.lane_id === done.id} onClick={run(() => moveTask(task.id, done.id, 0))}>
          <span className="menu-check" />
          Mark done
          <Keys of="mark-done" />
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
          <Keys of="release-task" />
        </button>
      )}
      {pins.some((pin) => pin.kind === "task" && pin.item_id === task.id) ? (
        <button role="menuitem" className="menu-item" onClick={run(() => unpinItem("task", task.id))}>
          <span className="menu-check" />
          Unpin
          <Keys of="pin-task" />
        </button>
      ) : (
        <button role="menuitem" className="menu-item" onClick={run(() => pinItem("task", task.id))}>
          <span className="menu-check" />
          Pin to sidebar
          <Keys of="pin-task" />
        </button>
      )}
      <button role="menuitem" className="menu-item" onClick={run(() => archiveTask(task.id))}>
        <span className="menu-check" />
        Archive
        <Keys of="archive-task" />
      </button>
      <button role="menuitem" className="menu-item destructive" onClick={run(() => deleteTask(task))}>
        <span className="menu-check" />
        Delete…
        <Keys of="delete-task" />
      </button>
    </div>
  );
}

import { Label, Lane, Module, Project, Task } from "../backend/types";
import { useEffect, useRef, useState } from "react";
import { TitleField } from "../components/TitleField";
import { TaskChips } from "../components/TaskChips";
import { Display } from "../display";
import { useModel } from "../model";

/** How long after a click a second one makes a double-click, and how far the pointer may stray. */
const DOUBLE_CLICK = { ms: 500, px: 5 };

/**
 * Runs `rename` on a double-click that starts on a title. The first click selects the item, which
 * opens its panel and moves the rows, so the second press can land on another row or a button: it is
 * taken here, wherever it lands, and nothing under it is clicked.
 */
function useTitleDoubleClick(rename: (id: string) => void) {
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);
  return (id: string, first: React.MouseEvent) => {
    stop.current?.();
    const near = (event: MouseEvent) => Math.hypot(event.clientX - first.clientX, event.clientY - first.clientY) <= DOUBLE_CLICK.px;
    const press = (event: Event) => {
      if (!near(event as MouseEvent)) return stop.current?.();
      event.preventDefault();
      event.stopPropagation();
      if (event.type !== "click") return;
      stop.current?.();
      rename(id);
    };
    const kinds = ["pointerdown", "mousedown", "click"];
    const timer = window.setTimeout(() => stop.current?.(), DOUBLE_CLICK.ms);
    kinds.forEach((kind) => window.addEventListener(kind, press, true));
    stop.current = () => {
      window.clearTimeout(timer);
      kinds.forEach((kind) => window.removeEventListener(kind, press, true));
      stop.current = null;
    };
  };
}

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

/** Up and Down select the row above or below, across lanes. */
function stepRow(row: HTMLElement, by: -1 | 1) {
  const rows = [...(row.closest(".list")?.querySelectorAll<HTMLElement>(".list-row") ?? [])];
  const next = rows[rows.indexOf(row) + by];
  next?.focus();
  next?.click();
}

/**
 * The work items as rows, grouped by lane in board order; a lane's "+" opens the sheet. A
 * double-click on a title edits it in place.
 */
export function ListView({ project, lanes, tasks, labels, modules, display, selectedId, onSelect, onMenu }: ListProps) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const createTask = useModel((state) => state.createTask);
  const may = useModel((state) => state.may("edit", project.id));
  const awaitSecondClick = useTitleDoubleClick(setRenaming);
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
              {may && (
                <button className="button icon small" aria-label={`New work item in ${lane.name}`} title={`New work item in ${lane.name}`} onClick={() => createTask(lane.id)}>
                  +
                </button>
              )}
            </header>
            {rows.map((task) => (
              // Not a <button>: the title field inside it needs its own spaces and clicks.
              <div
                key={task.id}
                role="button"
                tabIndex={0}
                className={`list-row${task.id === selectedId ? " selected" : ""}`}
                onClick={() => onSelect(task)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || event.metaKey || event.ctrlKey || event.altKey) return;
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    return stepRow(event.currentTarget, event.key === "ArrowDown" ? 1 : -1);
                  }
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onSelect(task);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  onMenu(task, event.clientX, event.clientY);
                }}
              >
                <span className="card-id">
                  {project.key}-{task.number}
                </span>
                {renaming === task.id ? (
                  <TitleField task={task} onClose={() => setRenaming(null)} />
                ) : (
                  <span className="list-title" onClick={(event) => may && awaitSecondClick(task.id, event)}>
                    {task.title}
                  </span>
                )}
                <span className="list-chips">
                  <TaskChips task={task} labels={labels} modules={modules} display={display} />
                </span>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}

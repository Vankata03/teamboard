import { Lane, Priority, Task, TaskKind } from "./backend/types";

// What the board and list show: the Display menu's choices (kept between launches) and the
// Filters (kept for the session, cleared when another project opens), as in the Mac app.

export type CardField = "priority" | "labels" | "module" | "due" | "agent";
export type Density = "comfortable" | "compact";
export type DoneWindow = "7" | "30" | "all";

export type Layout = "board" | "list";

export interface Display {
  /** The Board tab shows Kanban lanes or a list grouped by lane. */
  layout: Layout;
  fields: Record<CardField, boolean>;
  backlog: boolean;
  density: Density;
  /** Done lanes show items finished in the last 7 or 30 days, or all of them. */
  doneWindow: DoneWindow;
}

export interface Filters {
  kinds: TaskKind[];
  priorities: Priority[];
  labels: string[];
  /** A module id, or `none` for items without one. */
  module: string | null;
}

export const NO_FILTERS: Filters = { kinds: [], priorities: [], labels: [], module: null };

export const DEFAULT_DISPLAY: Display = {
  layout: "board",
  fields: { priority: true, labels: true, module: true, due: true, agent: true },
  backlog: true,
  density: "comfortable",
  doneWindow: "all",
};

export const CARD_FIELDS: { field: CardField; label: string }[] = [
  { field: "priority", label: "Priority" },
  { field: "labels", label: "Labels" },
  { field: "module", label: "Module" },
  { field: "due", label: "Due date" },
  { field: "agent", label: "Agent" },
];

export function filtering(filters: Filters): boolean {
  return filters.kinds.length + filters.priorities.length + filters.labels.length > 0 || filters.module !== null;
}

const DAY = 86_400_000;

/** The items the board shows, in store order: filters match every chosen group, any value in one. */
export function visibleTasks(tasks: Task[], lanes: Lane[], filters: Filters, display: Display, now = Date.now()): Task[] {
  const done = new Set(lanes.filter((lane) => lane.status === "done").map((lane) => lane.id));
  const since = display.doneWindow === "all" ? null : now - Number(display.doneWindow) * DAY;
  return tasks.filter(
    (task) =>
      (filters.kinds.length === 0 || filters.kinds.includes(task.kind)) &&
      (filters.priorities.length === 0 || filters.priorities.includes(task.priority)) &&
      (filters.labels.length === 0 || filters.labels.some((id) => task.label_ids.includes(id))) &&
      (filters.module === null || (filters.module === "none" ? !task.module_id : task.module_id === filters.module)) &&
      (since === null || !done.has(task.lane_id) || (task.completed_at ?? task.created_at) >= since),
  );
}

/**
 * Where a drop lands in the whole lane when the board shows only some of its items: just before
 * the shown item that now follows it, else just after the one before it.
 */
export function storeIndex(id: string, shown: string[], all: string[]): number {
  const others = all.filter((other) => other !== id);
  const at = shown.indexOf(id);
  const next = shown.slice(at + 1).find((other) => others.includes(other));
  if (next) return others.indexOf(next);
  const previous = shown
    .slice(0, at)
    .reverse()
    .find((other) => others.includes(other));
  return previous ? others.indexOf(previous) + 1 : 0;
}

/** Today's date as `YYYY-MM-DD`, in local time. */
export function today(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** "Dec 16", or "Dec 16, 2027" outside this year. */
export function shortDate(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const value = new Date(year, month - 1, day);
  const sameYear = year === new Date().getFullYear();
  return value.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

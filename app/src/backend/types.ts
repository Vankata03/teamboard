// The core's models as the JSON bridge sends them (serde field names, lowercase enums).
// Only the fields the screens use are listed; the rest pass through untouched on writes.

export type TaskStatus = "backlog" | "todo" | "doing" | "done";
export type Priority = "none" | "low" | "medium" | "high" | "urgent";
export type TaskKind = "task" | "bug" | "feature" | "improvement";

export interface Project {
  id: string;
  name: string;
  key: string;
  archived: boolean;
  sort_order: number;
  color: string;
  [field: string]: unknown;
}

export interface Lane {
  id: string;
  project_id: string;
  name: string;
  status: TaskStatus;
  sort_order: number;
}

export interface Task {
  id: string;
  project_id: string;
  lane_id: string;
  number: number;
  title: string;
  notes: string;
  status: TaskStatus;
  priority: Priority;
  kind: TaskKind;
  sort_order: number;
  [field: string]: unknown;
}

/** An error the store answered with; `kind` is `storage`, `not_found`, `invalid_input`, `import` or `bad_call`. */
export class StoreError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

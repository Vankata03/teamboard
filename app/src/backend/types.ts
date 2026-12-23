// The core's models as the JSON bridge sends them (serde field names, lowercase enums).
// Only the fields the screens use are listed; the rest pass through untouched on writes.

export type TaskStatus = "backlog" | "todo" | "doing" | "done";
export type Priority = "none" | "low" | "medium" | "high" | "urgent";
export type TaskKind = "task" | "bug" | "feature" | "improvement";
export type AgentSession = "" | "working" | "blocked" | "idle";

/** What an import added: counts of projects and work items in the file. */
export interface ImportSummary {
  projects: number;
  tasks: number;
  /** Where a Replace import saved the data it deleted; null for Merge. */
  backup: string | null;
}

/** What a drop into another swimlane also changes. */
export type SwimlaneMove =
  | { by: "module"; module_id: string | null }
  | { by: "priority"; priority: Priority }
  | { by: "label"; from_label_id: string | null; to_label_id: string | null };

export type PinKind = "task" | "module" | "cycle";

/** A work item or module pinned to its project's part of the sidebar. */
export interface Pin {
  id: string;
  project_id: string;
  kind: PinKind;
  item_id: string;
  sort_order: number;
}

export type LinkKind = "blocks" | "relates" | "evidence";

/** A link between two work items (`blocks`, `relates`), or from one to a URL or path (`evidence`). */
export interface ItemLink {
  id: string;
  source_item: string;
  kind: LinkKind;
  target_item: string | null;
  target_ref: string | null;
  created_at: number;
}

export interface Project {
  id: string;
  name: string;
  key: string;
  archived: boolean;
  sort_order: number;
  color: string;
  notes: string;
  icon: string;
  /** Up to three `#RRGGBB` gradient colors; none uses the project color. */
  theme_colors?: string[];
  theme_mode?: ThemeMode;
  /** 0 to 100. */
  theme_intensity?: number;
  /** 0 to 100. */
  theme_grain?: number;
  [field: string]: unknown;
}

/** A project theme's sidebar: follow the system, or always light or dark. */
export type ThemeMode = "auto" | "light" | "dark";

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
  label_ids: string[];
  module_id: string | null;
  /** `YYYY-MM-DD`, or null. */
  due_date: string | null;
  /** Milliseconds since 1970. */
  created_at: number;
  completed_at: number | null;
  /** The agent that holds the item or held it last; empty when none did. */
  agent: string;
  agent_session: AgentSession;
  /** A full commit hash once resolved against the project's repository. */
  commit_id: string | null;
  /** Git's committer time for `commit_id`, ISO 8601; read-only. */
  commit_date: string | null;
  [field: string]: unknown;
}

export interface Label {
  id: string;
  project_id: string;
  name: string;
  /** A color token, like `orange`. */
  color: string;
  sort_order: number;
}

export interface Module {
  id: string;
  project_id: string;
  name: string;
  description: string;
  sort_order: number;
}

export interface SearchResults {
  projects: Project[];
  tasks: Task[];
  modules: Module[];
}

/** One History entry of a task. `seq` restores it (`t<seq>`); 0 for entries that can't be. */
export interface TaskChange {
  task_id: string;
  at: number;
  field: string;
  old_value: string;
  new_value: string;
  actor: string;
  /** Empty for an edit on this device; `applied`, `older`, `refused` or `renumbered` otherwise. */
  outcome: string;
  seq?: number;
}

/** A workspace the desktop app can open (docs/adr/0004-workspaces-local-joined-or-hosted.md). */
export interface Workspace {
  id: string;
  name: string;
  kind: "local";
  path: string;
}

export interface WorkspaceList {
  workspaces: Workspace[];
  current: string | null;
  /** True when the app was started on one store (`OPENBOARD_STORE`): no switching or adding. */
  pinned: boolean;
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

/** The `openboard` command shipped with the app (`app/src-tauri/src/command.rs`). */
export interface CommandStatus {
  /** Its path, or null when this copy of the app has none to share; `detail` says why. */
  executable: string | null;
  /** New terminals find it. */
  installed: boolean;
  can_change: boolean;
  detail: string;
  /** The line that connects Claude Code to the open workspace. */
  mcp: string | null;
  /** The same for Claude Code inside WSL; null outside Windows. */
  mcp_wsl: string | null;
}

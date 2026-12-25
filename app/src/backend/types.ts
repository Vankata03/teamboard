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

/** What a new project starts with; an empty key is made from the name. */
export type NewProject = Pick<Project, "name" | "key" | "icon" | "color"> & Required<Pick<Project, "theme_colors" | "theme_mode" | "theme_intensity" | "theme_grain">>;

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

/** One commit of a project's linked repository, as `git show --stat` prints it. */
export interface CommitDetails {
  /** The full hash. */
  id: string;
  /** The local working tree. */
  repository: string;
  text: string;
  /** Its page on GitHub, when the repository's origin is there. */
  github_url: string | null;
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

/** A workspace the app can open (docs/adr/0004-workspaces-local-joined-or-hosted.md). */
export interface Workspace {
  id: string;
  name: string;
  /** A file on this computer, or one of the team server the page came from. */
  kind: "local" | "server";
  /** The local store's file; empty for a server's. */
  path: string;
  /** What the user may do in a server's workspace; a local one is all theirs. */
  role?: Role;
  /** Projects of a server's workspace that a grant makes read-only for the user. */
  read_only?: string[];
}

export interface WorkspaceList {
  workspaces: Workspace[];
  current: string | null;
  /** True when the app was started on one store (`OPENBOARD_STORE`): no switching or adding. */
  pinned: boolean;
  /** Why no workspace opened on start; null once one is open, and on a fresh machine. */
  failure: LaunchFailure | null;
}

export interface LaunchFailure {
  /** The workspace that didn't open; null when the list of workspaces itself can't be read. */
  workspace: Workspace | null;
  /** The file that didn't open: the workspace's store, or the list. */
  path: string;
  message: string;
}

// The team server's accounts (docs/architecture/SERVER-API.md, "Shapes").

export type Role = "owner" | "admin" | "member" | "viewer";
/** A grant for one project: it narrows a member's or viewer's role there and never widens it. */
export type ProjectRole = "member" | "viewer" | "none";

export interface User {
  id: string;
  email: string;
  name: string;
  /** What History keeps as the actor; it never changes. */
  handle: string;
  server_admin: boolean;
}

export interface Me {
  user: User;
  workspaces: { id: string; name: string; role: Role; read_only: string[] }[];
}

/** What an accepted invite answers: `workspace_id` is where it led. */
export interface Joined extends Me {
  workspace_id: string;
}

export interface Member {
  user_id: string;
  email: string;
  name: string;
  handle: string;
  role: Role;
  joined_at: number;
}

export interface Invite {
  id: string;
  role: Role;
  created_by: string;
  created_at: number;
  expires_at: number;
}

export interface Grant {
  user_id: string;
  project_id: string;
  role: ProjectRole;
}

/** What an invite says before it's accepted, with names. */
export interface InviteOffer {
  workspace: string;
  role: Role;
  invited_by: string;
}

/**
 * An error the store answered with; `kind` is `storage`, `not_found`, `invalid_input`, `import` or
 * `bad_call`. The team server adds its own (`signed_out`, `forbidden`, …), and the browser client
 * `offline` when no answer came.
 */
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

// Connectors, as the core's hub answers (`core/src/connector/app.rs`).

export interface ConnectorField {
  key: string;
  label: string;
  /** `text`, `secret`, `url`, `number`, `toggle`, `choice`, `list`, `folder`, `file`, `duration`, `project`, `lane`, `label`, `module` or `mapping`. */
  kind: string;
  help: string;
  link: string;
  placeholder: string;
  default_json: string | null;
  required: boolean;
  options: string[];
  /** The name of a list the connector looks up (`options`), or empty. */
  options_from: string;
}

export interface ConnectorValue {
  key: string;
  /** The saved value as JSON text; never a secret's. */
  value_json: string | null;
  secret_saved: boolean;
}

export interface ConnectorAction {
  id: string;
  label: string;
  input: "" | "file" | "folder";
}

export interface ConnectorPermission {
  name: string;
  means: string;
  is_new: boolean;
}

export interface ConnectorQuestion {
  title: string;
  message: string;
  choices: { action: string; label: string; destructive: boolean }[];
}

export interface ConnectorInfo {
  id: string;
  name: string;
  version: string;
  author: string;
  homepage: string;
  mode: "schedule" | "always" | "on-change" | "manual";
  /** How often it runs here, and the fastest its manifest allows (`schedule` only). */
  every: string;
  fastest: string;
  fastest_seconds: number;
  next_run: number | null;
  enabled: boolean;
  permissions: ConnectorPermission[];
  check: boolean;
  on_remove: boolean;
  settings: ConnectorField[];
  project_settings: ConnectorField[];
  values: ConnectorValue[];
  actions: ConnectorAction[];
  /** Labels of required settings still empty. */
  missing: string[];
  /** Ids of the projects it's on for. */
  projects: string[];
  last_run: { ended_at: number; status: string; error: string; setting: string } | null;
  running: boolean;
  live_status: string;
  progress: number | null;
  /** Why it needs a look, or empty. */
  attention: string;
  question: ConnectorQuestion | null;
  folder: string;
}

export interface ConnectorProject {
  enabled: boolean;
  values: ConnectorValue[];
}

/** What adding a folder would do. */
export interface ConnectorProposal {
  id: string;
  name: string;
  version: string;
  author: string;
  homepage: string;
  installed_version: string | null;
  permissions: ConnectorPermission[];
}

export interface ConnectorAnswer {
  ok: boolean;
  message: string;
  setting: string;
}

export interface ConnectorOption {
  value: string;
  label: string;
}

/** An item outside OpenBoard a connector tied a work item to. */
export interface OutsideLink {
  id: string;
  connector: string;
  outside_id: string;
  url: string;
}

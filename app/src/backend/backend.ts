import { invoke } from "@tauri-apps/api/core";
import { CommitDetails, CommandStatus, ConnectorAnswer, ConnectorInfo, ConnectorOption, ConnectorProject, ConnectorProposal, ImportSummary, OutsideLink, ItemLink, Label, Lane, LinkKind, Module, NewProject, Pin, PinKind, Project, SwimlaneMove, SearchResults, StoreError, Task, TaskChange, TaskStatus, Workspace, WorkspaceList } from "./types";

/**
 * Everything the screens read and write in the open workspace. Screens never know which
 * implementation they have: `TauriBackend` calls the local store in the desktop app; an
 * `HttpBackend` will call the team server from the browser (docs/architecture/PLAN.md, "The front
 * end"). Method names follow the store's own (`core/src/ffi.rs`).
 */
export interface Backend {
  /** Changes whenever another connection (an agent, the command) wrote to the store. */
  dataVersion(): Promise<number>;
  /** Projects in sidebar order; archived ones only with `includeArchived`. */
  projects(includeArchived?: boolean): Promise<Project[]>;
  lanes(projectId: string): Promise<Lane[]>;
  tasks(projectId: string): Promise<Task[]>;
  /** One work item in any project, or null when there's none with that id. */
  task(id: string): Promise<Task | null>;
  labels(projectId: string): Promise<Label[]>;
  modules(projectId: string): Promise<Module[]>;
  createTask(laneId: string, title: string, atTop: boolean): Promise<Task>;
  updateTask(task: Task): Promise<Task>;
  /** Saves only the fields in which `edited` differs from `base`, so an edit made elsewhere meanwhile stays. */
  updateTaskFrom(base: Task, edited: Task): Promise<Task>;
  /** Puts the task at `index` in the lane, counted without the task itself. */
  moveTask(id: string, laneId: string, index: number): Promise<Task>;
  setTaskLabels(taskId: string, labelIds: string[]): Promise<void>;
  /** A move that also sets the module, priority, or label of the swimlane it lands in. */
  moveTaskToSwimlane(id: string, laneId: string, index: number, swimlane: SwimlaneMove | null): Promise<Task>;
  pins(projectId: string): Promise<Pin[]>;
  pinItem(kind: PinKind, itemId: string): Promise<Pin>;
  unpinItem(kind: PinKind, itemId: string): Promise<void>;
  movePin(id: string, index: number): Promise<void>;
  /** Deletes for good, with its History. Prefer `archiveTask`. */
  deleteTask(id: string): Promise<void>;
  /** Hands an item back from the agent shown as holding it. The app never claims. */
  releaseTask(id: string, agent: string): Promise<Task>;
  archiveTask(id: string): Promise<Task>;
  restoreTask(id: string): Promise<Task>;
  archivedTasks(projectId: string): Promise<Task[]>;
  taskHistory(taskId: string): Promise<TaskChange[]>;
  /** Sets back the value a History entry set, as a new edit. */
  restoreChange(seq: number): Promise<void>;

  createProject(name: string): Promise<Project>;
  /** Creates a project with what the New Project form holds; an empty key is picked from the name. */
  createProjectFrom(draft: NewProject): Promise<Project>;
  /** The free key the store would give a project with this name. */
  suggestProjectKey(name: string): Promise<string>;
  /** Puts an active project at `index` among the active ones (sidebar order). */
  moveProject(id: string, index: number): Promise<void>;
  renameProject(id: string, name: string): Promise<Project>;
  setProjectArchived(id: string, archived: boolean): Promise<Project>;
  /** Saves name, key, notes, icon, color and theme as given. */
  updateProject(project: Project): Promise<Project>;
  deleteProject(id: string): Promise<void>;
  /** The linked Git working tree, or null. */
  projectRepository(projectId: string): Promise<string | null>;
  /** Reads a commit from the project's linked repository; refused when none is linked or it isn't there. */
  commitDetails(projectId: string, id: string): Promise<CommitDetails>;
  /**
   * Saves name, key, notes, the edited labels, a new label (none with an empty name) and the
   * repository together; nothing is saved when any is refused.
   */
  saveProjectSettings(project: Project, labels: Label[], newLabel: { name: string; color: string }, repository: string | null): Promise<Project>;

  createLabel(projectId: string, name: string, color: string): Promise<Label>;
  updateLabel(label: Label): Promise<Label>;
  deleteLabel(id: string): Promise<void>;
  createModule(projectId: string, name: string, description: string): Promise<Module>;
  updateModule(module: Module): Promise<Module>;
  deleteModule(id: string): Promise<void>;

  createLane(projectId: string, name: string, status: TaskStatus): Promise<Lane>;
  renameLane(id: string, name: string): Promise<Lane>;
  setLaneStatus(id: string, status: TaskStatus): Promise<Lane>;
  /** Puts the lane at `index` among the board lanes (0 is the first after the backlog). */
  moveLane(id: string, index: number): Promise<void>;
  /** Where a deleted lane's tasks go: the board lane before it, else the next one, else the backlog. */
  laneReceivingTasks(id: string): Promise<Lane>;
  /** Deletes a lane; its tasks move to `moveTasksTo`. */
  deleteLane(id: string, moveTasksTo: string): Promise<void>;

  search(query: string, limit: number): Promise<SearchResults>;

  /** Links that start or end at the item. */
  itemLinks(taskId: string): Promise<ItemLink[]>;
  /** `target` is a work item id for `blocks` and `relates`, a URL or path for `evidence`. */
  createItemLink(sourceId: string, kind: LinkKind, target: string): Promise<ItemLink>;
  deleteItemLink(id: string): Promise<void>;
  /** The items outside OpenBoard that connectors tied it to. */
  outsideLinks(taskId: string): Promise<OutsideLink[]>;
  /** Items in the project an unfinished item blocks. */
  blockedTaskIds(projectId: string): Promise<string[]>;
}

/** Export and import through files the user picks: the desktop app's own, like `Workspaces`. */
export interface DataFiles {
  /** All data (no project) or one project; the saved path, or null when the user cancelled. */
  exportFile(projectId: string | null, suggested: string): Promise<string | null>;
  pickImportFile(): Promise<string | null>;
  importFile(path: string, mode: "merge" | "replace"): Promise<ImportSummary>;
  /** Backs up the open workspace beside its file; answers the backup's path. */
  backupNow(): Promise<string>;
  /** Backs up when the last automatic backup is a day old; its path, or null when not due. */
  backupIfDue(): Promise<string | null>;
}

/**
 * Handing things to the system. Only http, https and mailto links open; a file path is shown in
 * its folder, never run. The browser client will open links in a new tab and show no files.
 */
export interface Shell {
  openUrl(url: string): Promise<void>;
  /** Opens a commit in GitNav (macOS only). */
  openGitNav(repository: string, id: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  /** Shows the open workspace's data file in the file manager. */
  showDataFile(): Promise<void>;
  /** Opens the open workspace's Backups folder. */
  showBackups(): Promise<void>;
  /** Asks for a file or folder, starting at `current`; null when cancelled. */
  pickPath(folder: boolean, current: string | null): Promise<string | null>;
}

/** The `openboard` command shipped with the desktop app, which agents and terminals run. */
export interface CommandLine {
  status(): Promise<CommandStatus>;
  /** Puts the command on the user's PATH, or takes it off. */
  setInstalled(on: boolean): Promise<void>;
}

/** The app's own icon in the taskbar or Dock, picked per device. The browser client has none. */
export interface AppIcons {
  /** `default`, or a style and look such as `columns-dark` (`icons/appIcons.ts`). */
  current(): Promise<string>;
  /** Shows the icon at once, and on every start from now on. */
  set(id: string): Promise<void>;
}

/**
 * Connectors: programs on this computer that tie the open workspace to something else
 * (`CONNECTORS.md`). The desktop app runs them; the browser client has none.
 */
export interface Connectors {
  /** Starts them when no other process runs them. `generation` moves when anything about them changed. */
  poll(): Promise<{ runs: boolean; generation: number }>;
  list(): Promise<ConnectorInfo[]>;
  /** One as a project has it. */
  project(id: string, projectId: string): Promise<ConnectorProject>;
  /** What adding the connector in `folder` would do, to show before asking. */
  inspect(folder: string): Promise<ConnectorProposal>;
  add(folder: string): Promise<ConnectorInfo>;
  /** Removes or resets it; the answer is what went wrong tidying up outside, or empty. */
  remove(id: string): Promise<string>;
  reset(id: string): Promise<string>;
  /** `valueJson` null clears the setting. */
  setValue(id: string, key: string, valueJson: string | null, projectId: string | null): Promise<void>;
  setEnabled(id: string, enabled: boolean, projectId: string | null): Promise<void>;
  /** A duration or a cron line; null goes back to its own pace. */
  setEvery(id: string, every: string | null): Promise<void>;
  runNow(id: string): Promise<void>;
  stopRun(id: string): Promise<void>;
  check(id: string): Promise<ConnectorAnswer>;
  options(id: string, name: string): Promise<ConnectorOption[]>;
  runAction(id: string, action: string, input: string | null): Promise<ConnectorAnswer>;
  log(id: string): Promise<string>;
}

/** True for links the app opens in the browser or mail program; anything else is a path. */
export function isWebLink(text: string): boolean {
  return /^(https?:\/\/|mailto:)\S/i.test(text.trim());
}

/** The desktop app's workspaces. The browser has one workspace, its server's, and no such list. */
export interface Workspaces {
  list(): Promise<WorkspaceList>;
  createLocal(name: string): Promise<Workspace>;
  open(id: string): Promise<Workspace>;
  /** Tries again to open the workspace used last; `list` then says how it went. */
  retry(): Promise<void>;
}

type Answer = { ok: unknown } | { error: { kind: string; message: string } };

/** Tauri rejects a command with its error string; turn it into a `StoreError`. */
async function command<T>(name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (failure) {
    throw new StoreError("app", String(failure));
  }
}

async function bridge<T>(name: "store_call" | "connector_call", method: string, args: Record<string, unknown>): Promise<T> {
  const answer = await command<Answer>(name, { method, args });
  if ("error" in answer) throw new StoreError(answer.error.kind, answer.error.message);
  return answer.ok as T;
}

export class TauriBackend implements Backend {
  private call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return bridge<T>("store_call", method, args);
  }

  dataVersion() {
    return this.call<number>("data_version");
  }
  projects(includeArchived = false) {
    return this.call<Project[]>("projects", { include_archived: includeArchived });
  }
  lanes(projectId: string) {
    return this.call<Lane[]>("lanes", { project_id: projectId });
  }
  tasks(projectId: string) {
    return this.call<Task[]>("tasks", { project_id: projectId });
  }
  task(id: string) {
    return this.call<Task | null>("task", { id });
  }
  labels(projectId: string) {
    return this.call<Label[]>("labels", { project_id: projectId });
  }
  modules(projectId: string) {
    return this.call<Module[]>("modules", { project_id: projectId });
  }
  createTask(laneId: string, title: string, atTop: boolean) {
    return this.call<Task>("create_task", { lane_id: laneId, title, at_top: atTop });
  }
  updateTask(task: Task) {
    return this.call<Task>("update_task", { task });
  }
  updateTaskFrom(base: Task, edited: Task) {
    return this.call<Task>("update_task_from", { base, task: edited });
  }
  moveTask(id: string, laneId: string, index: number) {
    return this.call<Task>("move_task", { id, lane_id: laneId, index });
  }
  async setTaskLabels(taskId: string, labelIds: string[]) {
    await this.call("set_task_labels", { task_id: taskId, label_ids: labelIds });
  }
  moveTaskToSwimlane(id: string, laneId: string, index: number, swimlane: SwimlaneMove | null) {
    return this.call<Task>("move_task_to_swimlane", { id, lane_id: laneId, index, swimlane });
  }
  pins(projectId: string) {
    return this.call<Pin[]>("pins", { project_id: projectId });
  }
  pinItem(kind: PinKind, itemId: string) {
    return this.call<Pin>("pin_item", { kind, item_id: itemId });
  }
  async unpinItem(kind: PinKind, itemId: string) {
    await this.call("unpin_item", { kind, item_id: itemId });
  }
  async movePin(id: string, index: number) {
    await this.call("move_pin", { id, index });
  }
  async deleteTask(id: string) {
    await this.call("delete_task", { id });
  }
  releaseTask(id: string, agent: string) {
    return this.call<Task>("release_task", { id, agent });
  }
  archiveTask(id: string) {
    return this.call<Task>("archive_task", { id });
  }
  restoreTask(id: string) {
    return this.call<Task>("restore_task", { id });
  }
  archivedTasks(projectId: string) {
    return this.call<Task[]>("archived_tasks", { project_id: projectId });
  }
  taskHistory(taskId: string) {
    return this.call<TaskChange[]>("task_history", { task_id: taskId });
  }
  async restoreChange(seq: number) {
    await this.call("restore_change", { change: `t${seq}` });
  }

  createProject(name: string) {
    return this.call<Project>("create_project", { name });
  }
  createProjectFrom(draft: NewProject) {
    return this.call<Project>("create_project_from", { draft });
  }
  suggestProjectKey(name: string) {
    return this.call<string>("suggest_project_key", { name });
  }
  async moveProject(id: string, index: number) {
    await this.call("move_project", { id, index });
  }
  renameProject(id: string, name: string) {
    return this.call<Project>("rename_project", { id, name });
  }
  setProjectArchived(id: string, archived: boolean) {
    return this.call<Project>("set_project_archived", { id, archived });
  }
  updateProject(project: Project) {
    return this.call<Project>("update_project", { project });
  }
  async deleteProject(id: string) {
    await this.call("delete_project", { id });
  }
  projectRepository(projectId: string) {
    return this.call<string | null>("project_repository", { project_id: projectId });
  }
  commitDetails(projectId: string, id: string) {
    return this.call<CommitDetails>("commit_details", { project_id: projectId, id });
  }
  saveProjectSettings(project: Project, labels: Label[], newLabel: { name: string; color: string }, repository: string | null) {
    return this.call<Project>("save_project_settings", { project, labels, new_label_name: newLabel.name, new_label_color: newLabel.color, repository });
  }

  createLabel(projectId: string, name: string, color: string) {
    return this.call<Label>("create_label", { project_id: projectId, name, color });
  }
  updateLabel(label: Label) {
    return this.call<Label>("update_label", { label });
  }
  async deleteLabel(id: string) {
    await this.call("delete_label", { id });
  }
  createModule(projectId: string, name: string, description: string) {
    return this.call<Module>("create_module", { project_id: projectId, name, description });
  }
  updateModule(module: Module) {
    return this.call<Module>("update_module", { module });
  }
  async deleteModule(id: string) {
    await this.call("delete_module", { id });
  }

  createLane(projectId: string, name: string, status: TaskStatus) {
    return this.call<Lane>("create_lane", { project_id: projectId, name, status });
  }
  renameLane(id: string, name: string) {
    return this.call<Lane>("rename_lane", { id, name });
  }
  setLaneStatus(id: string, status: TaskStatus) {
    return this.call<Lane>("set_lane_status", { id, status });
  }
  async moveLane(id: string, index: number) {
    await this.call("move_lane", { id, index });
  }
  laneReceivingTasks(id: string) {
    return this.call<Lane>("lane_receiving_tasks", { id });
  }
  async deleteLane(id: string, moveTasksTo: string) {
    await this.call("delete_lane", { id, move_tasks_to: moveTasksTo });
  }

  search(query: string, limit: number) {
    return this.call<SearchResults>("search", { query, limit });
  }

  itemLinks(taskId: string) {
    return this.call<ItemLink[]>("item_links", { task_id: taskId });
  }
  createItemLink(sourceId: string, kind: LinkKind, target: string) {
    const evidence = kind === "evidence";
    return this.call<ItemLink>("create_item_link", {
      source_item: sourceId,
      kind,
      target_item: evidence ? null : target,
      target_ref: evidence ? target : null,
    });
  }
  async deleteItemLink(id: string) {
    await this.call("delete_item_link", { id });
  }
  outsideLinks(taskId: string) {
    return this.call<OutsideLink[]>("outside_links", { task_id: taskId, connector: null });
  }
  blockedTaskIds(projectId: string) {
    return this.call<string[]>("blocked_task_ids", { project_id: projectId });
  }
}

export class TauriDataFiles implements DataFiles {
  exportFile(projectId: string | null, suggested: string) {
    return command<string | null>("export_file", { projectId, suggested });
  }
  pickImportFile() {
    return command<string | null>("pick_import_file", {});
  }
  importFile(path: string, mode: "merge" | "replace") {
    return command<ImportSummary>("import_file", { path, mode });
  }
  backupNow() {
    return command<string>("backup_now", {});
  }
  backupIfDue() {
    return command<string | null>("backup_if_due", {});
  }
}

export class TauriWorkspaces implements Workspaces {
  list() {
    return command<WorkspaceList>("workspace_list", {});
  }
  createLocal(name: string) {
    return command<Workspace>("workspace_create_local", { name });
  }
  open(id: string) {
    return command<Workspace>("workspace_open", { id });
  }
  async retry() {
    await command("workspace_retry", {});
  }
}

export class TauriConnectors implements Connectors {
  private call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return bridge<T>("connector_call", method, args);
  }

  poll() {
    return this.call<{ runs: boolean; generation: number }>("poll");
  }
  list() {
    return this.call<ConnectorInfo[]>("list");
  }
  project(id: string, projectId: string) {
    return this.call<ConnectorProject>("project", { id, project_id: projectId });
  }
  inspect(folder: string) {
    return this.call<ConnectorProposal>("inspect", { folder });
  }
  add(folder: string) {
    return this.call<ConnectorInfo>("add", { folder });
  }
  remove(id: string) {
    return this.call<string>("remove", { id });
  }
  reset(id: string) {
    return this.call<string>("reset", { id });
  }
  setValue(id: string, key: string, valueJson: string | null, projectId: string | null) {
    return this.call<void>("set_value", { id, key, value_json: valueJson, project_id: projectId });
  }
  setEnabled(id: string, enabled: boolean, projectId: string | null) {
    return this.call<void>("set_enabled", { id, enabled, project_id: projectId });
  }
  setEvery(id: string, every: string | null) {
    return this.call<void>("set_every", { id, every });
  }
  runNow(id: string) {
    return this.call<void>("run_now", { id });
  }
  stopRun(id: string) {
    return this.call<void>("stop_run", { id });
  }
  check(id: string) {
    return this.call<ConnectorAnswer>("check", { id });
  }
  options(id: string, name: string) {
    return this.call<ConnectorOption[]>("options", { id, name });
  }
  runAction(id: string, action: string, input: string | null) {
    return this.call<ConnectorAnswer>("run_action", { id, action, input });
  }
  log(id: string) {
    return this.call<string>("log", { id });
  }
}

export class TauriCommandLine implements CommandLine {
  status() {
    return command<CommandStatus>("command_status", {});
  }
  async setInstalled(on: boolean) {
    await command("command_set_installed", { on });
  }
}

export class TauriAppIcons implements AppIcons {
  current() {
    return command<string>("app_icon", {});
  }
  async set(id: string) {
    await command("set_app_icon", { id });
  }
}

export class TauriShell implements Shell {
  async openUrl(url: string) {
    await command("open_url", { url });
  }
  async openGitNav(repository: string, id: string) {
    await command("open_gitnav", { repository, id });
  }
  async revealPath(path: string) {
    await command("reveal_path", { path });
  }
  pickPath(folder: boolean, current: string | null) {
    return command<string | null>("pick_path", { folder, current });
  }
  async showDataFile() {
    await command("show_data_file", {});
  }
  async showBackups() {
    await command("show_backups", {});
  }
}

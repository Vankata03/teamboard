import { CommitDetails, CommandStatus, Device, Found, HostStatus, NewAccount, RefusedChange, ServerAddress, TeamState, Visit, ConnectorAnswer, ConnectorInfo, ConnectorOption, ConnectorProject, ConnectorProposal, ImportSummary, OutsideLink, Grant, Invite, InviteOffer, Joined, Me, Member, ProjectRole, Role, ItemLink, Label, Lane, LinkKind, Module, NewProject, Pin, PinKind, Project, SwimlaneMove, SearchResults, Task, TaskChange, TaskStatus, Workspace, WorkspaceList } from "./types";

/**
 * Everything the screens read and write in the open workspace. Screens never know which
 * implementation they have: `TauriBackend` (`tauri.ts`) calls the local store in the desktop app,
 * `HttpBackend` (`http.ts`) the team server from the browser; `host.ts` picks one. Method names
 * follow the store's own (`core/src/ffi.rs`).
 */
export interface Backend {
  /**
   * The same store calls, which stay with this workspace when the user opens another one between them.
   * The desktop app has one store open at a time: there a change of workspace waits for them instead.
   */
  within(workspaceId: string | null): Backend;
  /**
   * Changes whenever something else (an agent, the command, another member) wrote to the store. Asked
   * every second, so it must be cheap: the browser answers with the last revision it heard of.
   */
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

/** Export and import through files the user picks. */
export interface DataFiles {
  /** All data (no project) or one project; a sentence that says where it went, or null when the user cancelled. */
  exportFile(projectId: string | null, suggested: string): Promise<string | null>;
  /** What `importFile` takes and the question before it shows: a path, or the file's name in the browser. */
  pickImportFile(): Promise<string | null>;
  importFile(path: string, mode: "merge" | "replace"): Promise<ImportSummary>;
}

/**
 * The account, and the members of the open workspace, on a team server: the one that served the page
 * in a browser, the open joined or hosted workspace's in the desktop app.
 */
export interface TeamAccount {
  /** Refused with `signed_out` when nobody is signed in. */
  me(): Promise<Me>;
  rename(name: string): Promise<Me>;
  /** Ends the user's other sessions. */
  changePassword(current: string, password: string): Promise<void>;
  /** The desktop apps the user is signed in on. */
  devices(): Promise<Device[]>;
  endDevice(id: string): Promise<void>;

  renameWorkspace(id: string, name: string): Promise<void>;
  members(workspaceId: string): Promise<Member[]>;
  setRole(workspaceId: string, userId: string, role: Role): Promise<Member>;
  /** Removes a member, or lets the user leave. */
  removeMember(workspaceId: string, userId: string): Promise<void>;
  grants(workspaceId: string): Promise<Grant[]>;
  /** A null role takes the grant away: the member's own role counts again. */
  setGrant(workspaceId: string, userId: string, projectId: string, role: ProjectRole | null): Promise<void>;

  invites(workspaceId: string): Promise<Invite[]>;
  /** The link holds the token, which the server shows only this once. */
  createInvite(workspaceId: string, role: Role, days: number): Promise<{ invite: Invite; link: string }>;
  revokeInvite(workspaceId: string, id: string): Promise<void>;
}

/** The team server a browser's page came from: signing in and out of it, and hearing from it. */
export interface TeamServer extends TeamAccount {
  /** Calls `tell` when any request finds that the session has ended. */
  whenSignedOut(tell: () => void): void;
  /**
   * Calls `tell` when the server knows the browser as somebody else than when the page started, from
   * here or from another tab. What asked gets no answer: the page has to start anew. `joined`: they
   * came in through an invite, which is used up.
   */
  whenAnotherUser(tell: (joined: boolean) => void): void;
  /** Waits for the changes on their way to the server; false when one of them failed. */
  changesArrived(): Promise<boolean>;
  /** `setup_needed` while the server has no account at all. */
  info(): Promise<{ version: string; setup_needed: boolean }>;
  /** Creates the first account and workspace, with the code from the server's log. */
  setUp(account: NewAccount & { code: string; workspace: string }): Promise<Me>;
  signIn(email: string, password: string): Promise<Me>;
  signOut(): Promise<void>;

  lookAtInvite(token: string): Promise<InviteOffer>;
  acceptInvite(token: string): Promise<Joined>;
  joinWithInvite(account: NewAccount & { token: string }): Promise<Joined>;

  /** Listens for changes to a workspace until the returned function is called. */
  listen(workspaceId: string, events: LiveEvents): { stop(): void; retryNow(): void };
}

/**
 * Team servers in the desktop app: joining one, sharing a workspace on one, the one inside this app, and
 * how the open workspace's sync goes (docs/architecture/SYNC.md, "Desktop shell commands"). The shell
 * keeps every token and makes every request.
 */
export interface Teams extends TeamAccount {
  /** Asks the server an address or an invite link names what it is. */
  look(link: string): Promise<Found>;
  signIn(at: ServerAddress, email: string, password: string): Promise<Visit>;
  /** Creates an account with an invite's token. */
  signUp(at: ServerAddress, invite: string, account: NewAccount): Promise<Visit>;
  /** The first account and workspace of a fresh server, with the code from its log. */
  setUp(at: ServerAddress, account: NewAccount & { code: string; workspace: string }): Promise<Visit>;
  acceptInvite(visit: string, invite: string): Promise<Visit>;
  /** Opens a copy of the workspace, which starts loading. */
  join(visit: string, workspaceId: string): Promise<Workspace>;
  /** Puts the open local workspace on the server; it stays open, joined. */
  share(visit: string, name: string): Promise<Workspace>;
  /** Signs out, unless a workspace on this computer uses the account. */
  leaveVisit(visit: string): Promise<void>;

  /** Starts the server in this app and opens its first workspace: a new one, or with `share` the open local one. */
  hostStart(host: NewAccount & { workspace: string; port?: number; share?: boolean }): Promise<Workspace>;
  hostStatus(): Promise<HostStatus>;
  hostSet(change: { running?: boolean; port?: number; keep_awake?: boolean }): Promise<HostStatus>;

  /** For the open workspace, as the user it belongs to. */
  signInAgain(password: string): Promise<void>;
  /** Stops syncing the open workspace. `keep` leaves it as a local one, otherwise its copy here is deleted. */
  leave(keep: boolean, leaveTeam: boolean): Promise<void>;
  syncNow(): Promise<void>;
  refused(): Promise<RefusedChange[]>;
  clearRefused(ids: number[]): Promise<void>;

  /** Null for a local workspace. */
  state(): Promise<TeamState | null>;
  /** Calls `tell` with each new state until the returned function is called. */
  whenState(tell: (state: TeamState | null) => void): () => void;
  /** An invite link the system opened before the page listened, once. */
  takeLink(): Promise<string | null>;
  whenLink(tell: (link: string) => void): () => void;
}

/** What a workspace's live connection reports. */
export interface LiveEvents {
  /** Something changed, whoever changed it. */
  changed(): void;
  /** Connected: `again` after a break, in which changes may have been missed. */
  connected(again: boolean): void;
  disconnected(): void;
  /** The server ended it for good: the session is over, or the user is no longer a member. */
  ended(why: "signed_out" | "not_a_member"): void;
}

/** What only a program on the user's own computer can do. The browser client has none of it. */
export interface Machine {
  /** Backs up the open workspace beside its file; answers the backup's path. */
  backupNow(): Promise<string>;
  /** Backs up when the last automatic backup is a day old; its path, or null when not due. */
  backupIfDue(): Promise<string | null>;
  /** Opens a commit in GitNav (macOS only). */
  openGitNav(repository: string, id: string): Promise<void>;
  /** Shows the open workspace's data file in the file manager. */
  showDataFile(): Promise<void>;
  /** Opens the open workspace's Backups folder. */
  showBackups(): Promise<void>;
  /** Asks for a file or folder, starting at `current`; null when cancelled. */
  pickPath(folder: boolean, current: string | null): Promise<string | null>;
  /** The window is about to close: `save` answers whether everything typed is saved. Returns a cleanup. */
  whenClosing(save: () => Promise<boolean>): () => void;
  /** What `keepDrafts` kept last, also before the app ended without closing; null when nothing. */
  readDrafts(): Promise<string | null>;
  /** Keeps unsaved texts on the disk in place of the ones before; null when there are none. */
  keepDrafts(texts: string | null): Promise<void>;
  /** Takes a workspace whose file is gone off the list. Nothing is deleted. */
  forgetWorkspace(id: string): Promise<void>;
}

/**
 * Handing things to the system. Only http, https and mailto links open; a file path is shown in
 * its folder, never run. The browser client opens links in a new tab and can't show files.
 */
export interface Shell {
  /** What a click on a file path does, for its tooltip. */
  pathHint: string;
  openUrl(url: string): Promise<void>;
  revealPath(path: string): Promise<void>;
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

/** The workspaces the user can switch between: files on this computer, or a server's. */
export interface Workspaces {
  list(): Promise<WorkspaceList>;
  /** On a server only its administrator may. */
  create(name: string): Promise<Workspace>;
  open(id: string): Promise<Workspace>;
  /** Tries again to open the workspace used last; `list` then says how it went. */
  retry(): Promise<void>;
}

/**
 * The store's methods by the names and arguments of the core's JSON bridge. Both implementations
 * send the same calls; they differ in how a call travels and in what tells them about changes.
 */
export abstract class BridgeBackend implements Backend {
  protected abstract call<T>(method: string, args?: Record<string, unknown>): Promise<T>;
  abstract dataVersion(): Promise<number>;
  abstract within(workspaceId: string | null): Backend;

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

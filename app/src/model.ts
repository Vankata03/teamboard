import { create } from "zustand";
import { isWebLink } from "./backend/backend";
import { CommitDetails, ConnectorInfo, Label, Lane, Me, Member, Module, Pin, PinKind, Priority, Project, StoreError, SwimlaneMove, Task, TaskKind, TaskStatus, WorkspaceList } from "./backend/types";
import { applySettings, loadSettings, reducedTransparency, saveSettings, Settings } from "./settings";
import type { SettingsPane } from "./settingsCatalog";
import { host } from "./host";
import { may, Permission } from "./permissions";
import { recall as read, remember as write } from "./storage";
import { DEFAULT_DISPLAY, Display, Filters, NO_FILTERS } from "./display";

// App state, like the Mac app's AppModel: the loaded arrays are written only here, and every store
// call goes through `attempt`, so a failure shows as `error` instead of being lost.

export type View = "overview" | "board" | "modules" | "labels" | "archived";
/** A project's tabs, in shortcut order (Ctrl/⌘ 1 to 4), as in the Mac app. List is a Board layout. */
export const TABS: { view: View; label: string }[] = [
  { view: "overview", label: "Overview" },
  { view: "board", label: "Board" },
  { view: "modules", label: "Modules" },
  { view: "labels", label: "Labels" },
];

/** The id of the New Project form's draft, which is in no store yet. */
export const DRAFT_ID = "new-project";
/** The colors a new project takes in turn. */
const DRAFT_COLORS = ["indigo", "blue", "teal", "green", "orange", "pink", "purple", "red"];

/** A one-field question: a name for a new project or lane, a rename. */
export interface Prompt {
  kind: "prompt";
  title: string;
  label: string;
  initial: string;
  action: string;
  submit(value: string): Promise<void>;
}

/** What the New Work Item sheet creates. */
export interface TaskDraft {
  laneId: string;
  title: string;
  notes: string;
  priority: Priority;
  kind: TaskKind;
  moduleId: string | null;
  labelIds: string[];
  dueDate: string | null;
  /** A commit hash or prefix, resolved against the project's repository; null for none. */
  commitId: string | null;
}

/** A question before something that can't be taken back easily. */
export interface Confirm {
  kind: "confirm";
  title: string;
  message: string;
  action: string;
  confirm(): Promise<void>;
}

/** One thing open over the window at a time; opening one closes the rest. */
export type Presentation =
  | null
  | { kind: "addWorkspace" }
  | { kind: "search" }
  | { kind: "projectSettings" }
  /** The theme editor beside the sidebar, for the open project or the New Project form's draft. */
  | { kind: "themeEditor"; draft?: boolean }
  /** All projects in one list to filter, over the sidebar's bottom bar. */
  | { kind: "projectList" }
  | { kind: "manageProjects" }
  /** A new module (none given) or one to edit. */
  | { kind: "module"; module?: Module }
  /** Settings: the pane shown last, a given one, or the pane of the setting to point out. */
  | { kind: "settings"; pane?: SettingsPane; reveal?: string }
  /** The connectors, with one of them open when its id is given. */
  | { kind: "connectors"; id?: string }
  /** What a connector's run asked. */
  | { kind: "connectorQuestion"; id: string }
  | { kind: "shortcuts" }
  /** A commit read from the project's repository. */
  | { kind: "commit"; commit: CommitDetails }
  /** The New Work Item sheet, starting in a lane when one is given. */
  | { kind: "newTask"; laneId?: string }
  /** The same sheet, editing a work item (⌘O / Ctrl+O, or the panel's Expand). */
  | { kind: "editTask"; taskId: string }
  /** A work item's right-click menu, at a point in the window. */
  | { kind: "taskMenu"; taskId: string; x: number; y: number }
  /** A lane header's right-click menu. */
  | { kind: "laneMenu"; laneId: string; x: number; y: number }
  /** Merge or Replace for the export file at `path`. */
  | { kind: "importChoice"; path: string }
  /** Members, invites and project access of the open workspace. */
  | { kind: "members" }
  | { kind: "message"; title: string; message: string }
  /** The icon picker of a project. */
  | { kind: "projectIcon"; projectId: string }
  /** A project's right-click menu (sidebar row, Home tile). */
  | { kind: "projectMenu"; projectId: string; x: number; y: number }
  | Prompt
  | Confirm;

/** What a browser shows in place of the app until the user is signed in to a workspace. */
export type Gate =
  /** Still asking the server who is signed in. */
  | { kind: "starting" }
  | { kind: "unreachable" }
  /** `ended`: the session ran out under an open workspace, which waits behind the form. */
  | { kind: "signIn"; ended?: boolean }
  /** The server has no account yet: the first one makes the first workspace. */
  | { kind: "setUp" }
  | { kind: "join"; token: string };

export interface State {
  /** The signed-in user of a team server; null in the desktop app. */
  me: Me | null;
  /** Null once the app itself shows, and always in the desktop app. */
  gate: Gate | null;
  /** The connection to the team server is down and is being tried again. */
  offline: boolean;
  /** The open workspace's members, for the names History shows. */
  members: Member[];
  /** Projects in which the server refused this member a change: a grant made them read-only. */
  readOnly: string[];
  /** How many calls the server refused for lack of rights: what the user may do has changed. */
  refusals: number;
  workspaces: WorkspaceList | null;
  projects: Project[];
  projectId: string | null;
  lanes: Lane[];
  tasks: Task[];
  labels: Label[];
  modules: Module[];
  view: View;
  /** Home shows instead of a project: what's due and in progress everywhere. */
  home: boolean;
  /** Every project's work items, loaded while Home shows. */
  everything: Task[];
  /** The open project's pins, in sidebar order. */
  pins: Pin[];
  /** Folded sidebar sections, kept between launches. */
  folded: string[];
  sidebarHidden: boolean;
  /** The window fills the screen. */
  fullScreen: boolean;
  /** What the New Project form in the sidebar holds, under `DRAFT_ID`; its key is empty until typed. */
  projectDraft: Project | null;
  sidebarWidth: number;
  /** The path of the last backup made in this session. */
  lastBackup: string | null;
  /** The open project's archived work items, loaded while the Archived view shows. */
  archived: Task[];
  selectedId: string | null;
  /** The project whose name is being edited in the page header. */
  renamingProjectId: string | null;
  /** Items an unfinished item blocks, in the open project. */
  blocked: string[];
  settings: Settings;
  display: Display;
  filters: Filters;
  presentation: Presentation;
  error: string | null;
  /** The store's `data_version` at the last load, to notice writes from agents and the command. */
  version: number | null;
  connectors: ConnectorInfo[];
  /** False when another process runs them; this app then only shows and sets them up. */
  connectorsRun: boolean;
  /** The hub's generation at the last load, to notice runs and changes. */
  connectorsAt: number | null;
  /** Questions put off with Decide later, until they change or the app restarts. */
  putOff: string[];

  /** Whether the user may do something here; `edit` is about the open project unless one is given. */
  may(what: Permission, projectId?: string | null): boolean;
  /** For a call made outside the model: remembers it when the server refused it for lack of rights. */
  noteRefusal(failure: unknown, projectId?: string | null): void;
  start(): Promise<void>;
  loadConnectors(): Promise<void>;
  pollConnectors(): Promise<void>;
  /** Runs every connector that's on and has what it needs, now. */
  runAllConnectors(): Promise<void>;
  /** Runs the action behind a question's choice; answers why it failed, or null. */
  answerConnector(id: string, action: string): Promise<string | null>;
  putOffQuestion(connector: ConnectorInfo): void;
  createWorkspace(name: string): Promise<void>;
  openWorkspace(id: string): Promise<void>;
  /** After a start that opened no workspace: tries the same one again. */
  retryLaunch(): Promise<void>;
  /** Asks for a folder, starting at `current`; null when cancelled. */
  chooseFolder(current: string | null): Promise<string | null>;
  openProject(id: string): Promise<void>;
  goHome(): Promise<void>;
  /** Opens the project `by` places after the open one (or Home's neighbour), wrapping around. */
  stepProject(by: -1 | 1): void;
  /** Opens a work item on its project's board, with the filters cleared so its card shows. */
  openTask(task: Task): Promise<void>;
  /** Shows a module's work items on its project's board. */
  openModule(module: Module): Promise<void>;
  toggleSidebar(): void;
  setSidebarWidth(width: number): void;
  backupNow(): Promise<void>;
  backupIfDue(): Promise<void>;
  reload(): Promise<void>;
  poll(): Promise<void>;
  setView(view: View): void;
  select(id: string | null): void;
  present(presentation: Presentation): void;
  setDisplay(display: Display): void;
  setSettings(settings: Settings): void;
  /** Creates a work item from the sheet; false when the store refused it. */
  createTaskFrom(draft: TaskDraft): Promise<boolean>;
  /** Creates a work item from a lane's field, title only; false when the store refused it. */
  addTask(laneId: string, title: string): Promise<boolean>;
  exportData(projectId: string | null): Promise<void>;
  importData(): Promise<void>;
  finishImport(path: string, mode: "merge" | "replace"): Promise<void>;
  setFilters(filters: Filters): void;
  /** Opens the New Work Item sheet. */
  createTask(laneId?: string): void;
  moveTask(id: string, laneId: string, index: number, swimlane?: SwimlaneMove | null): Promise<void>;
  /**
   * Saves the edit sheet: what differs from `opened`, the item as it was when the sheet opened, so a
   * change made elsewhere meanwhile to something this sheet didn't touch stays.
   */
  saveTaskFrom(opened: Task, draft: TaskDraft): Promise<boolean>;
  pinItem(kind: PinKind, itemId: string): Promise<void>;
  unpinItem(kind: PinKind, itemId: string): Promise<void>;
  movePin(pin: Pin, by: -1 | 1): Promise<void>;
  /** Puts a pin at a place in the sidebar's order, counted over all of the project's pins. */
  movePinTo(id: string, index: number): Promise<void>;
  /** Folds or unfolds a sidebar section (`pinned`, `modules`, `labels`). */
  toggleSection(section: string): void;
  /**
   * Changes some fields of a work item. The change shows at once and builds on the newest copy, so
   * two quick edits don't send the first one's stale fields with the second. `known` stands in for an
   * item that has left the page meanwhile. False when it wasn't saved; the change is then undone.
   */
  editTask(id: string, patch: Partial<Task>, known?: Task): Promise<boolean>;
  setTaskLabels(task: Task, labelIds: string[]): Promise<void>;
  archiveTask(id: string): Promise<void>;
  deleteTask(task: Task): void;
  releaseTask(task: Task): Promise<void>;
  restoreTask(id: string): Promise<void>;
  /** Asks for a new title. */
  renameTask(task: Task): void;
  /** Moves the item to the top of the lane `by` places left or right; nothing at either end. */
  stepTaskLane(id: string, by: -1 | 1): Promise<void>;
  /** Moves the item to the top of the project's first Done lane. */
  markDone(id: string): Promise<void>;
  /** A web or mail link opens in its program; anything else is taken as a path and shown in its folder. */
  openExternal(target: string): Promise<void>;
  /** Shows a work item's commit where Settings says: here, on GitHub, or in GitNav. */
  openCommit(task: Task): Promise<void>;
  showDataFile(): Promise<void>;
  showBackups(): Promise<void>;

  /** Opens the New Project form in the sidebar, showing the sidebar when it's hidden. */
  newProject(): void;
  editProjectDraft(patch: Partial<Project>): void;
  cancelNewProject(): void;
  /** Creates a project from the New Project form and opens it; false when the store refused it. */
  createProject(): Promise<boolean>;
  /** Opens or closes the list of all projects, showing the sidebar when it's hidden. */
  toggleProjectList(): void;
  /** Moves an active project `by` places in the sidebar order. */
  moveProject(id: string, by: -1 | 1): Promise<void>;
  /** Puts an active project at a place in the sidebar order. */
  moveProjectTo(id: string, index: number): Promise<void>;
  /** Edits the open project's name in the page header, or asks for the name of another one. */
  renameProject(project?: Project): void;
  /** Ends the edit in the page header; an empty name changes nothing. */
  finishRenamingProject(name: string): Promise<void>;
  /** Sets a project's icon, an emoji; empty for none. */
  setProjectIcon(id: string, icon: string): Promise<void>;
  archiveProject(project?: Project): void;
  restoreProject(id: string): Promise<void>;
  deleteProject(project: Project): void;
  /** `labels` are the edited ones; `newLabel` is one typed but not added yet (an empty name for none). */
  saveProjectSettings(project: Project, labels: Label[], newLabel: { name: string; color: string }, repository: string | null): Promise<boolean>;
  moveLane(lane: Lane, by: -1 | 1): Promise<void>;
  /** The new label, or undefined when the store refused it. */
  createLabel(name: string, color: string): Promise<Label | undefined>;
  updateLabel(label: Label): Promise<void>;
  deleteLabel(label: Label): void;
  saveModule(module: Module | undefined, name: string, description: string): Promise<boolean>;
  deleteModule(module: Module): void;
  newLane(): void;
  renameLane(lane: Lane): void;
  setLaneStatus(lane: Lane, status: TaskStatus): Promise<void>;
  deleteLane(lane: Lane): Promise<void>;
}

export const { backend, workspaces, dataFiles, shell, desktop, server } = host;

let edits: Promise<void> = Promise.resolve();

/** Fields a later edit changed while this one was on its way, so its answer doesn't undo them. */
function pendingFields(now: Task, sent: Task): Partial<Task> {
  return Object.fromEntries(Object.entries(now).filter(([field, value]) => value !== sent[field]));
}

const questionKey = (connector: ConnectorInfo) => [connector.id, connector.question?.title, connector.question?.message].join("\n");

/** On, with every setting it needs, and not running already. */
export const readyToRun = (connector: ConnectorInfo) => (connector.enabled || connector.projects.length > 0) && connector.missing.length === 0 && !connector.running;

const remembered = {
  project: (): string | null => read("project"),
  view: (): View => {
    const view = read("view");
    return view === "overview" || view === "modules" || view === "labels" ? view : "board";
  },
  display: (): Display => {
    try {
      const saved = JSON.parse(read("display") ?? "{}");
      return { ...DEFAULT_DISPLAY, ...saved, fields: { ...DEFAULT_DISPLAY.fields, ...saved.fields } };
    } catch {
      return DEFAULT_DISPLAY;
    }
  },
};

/** `list` with the item `id` at `index`; null when it isn't there or is there already. */
function reordered<T extends { id: string }>(list: T[], id: string, index: number): T[] | null {
  const item = list.find((each) => each.id === id);
  if (!item || index < 0 || index >= list.length || list[index].id === id) return null;
  const rest = list.filter((each) => each.id !== id);
  return [...rest.slice(0, index), item, ...rest.slice(index)];
}

/**
 * The loaded work items as they'll be after a drop: the item in its new lane, at its place, with what
 * its new swimlane sets. The places are only this page's until the store's come with the reload.
 */
function dropped(tasks: Task[], id: string, laneId: string, index: number, swimlane: SwimlaneMove | null, lanes: Lane[]): Task[] {
  const task = tasks.find((each) => each.id === id);
  if (!task) return tasks;
  const moved: Task = { ...task, lane_id: laneId, status: lanes.find((lane) => lane.id === laneId)?.status ?? task.status };
  if (swimlane?.by === "module") moved.module_id = swimlane.module_id;
  else if (swimlane?.by === "priority") moved.priority = swimlane.priority;
  else if (swimlane?.by === "label") moved.label_ids = [...task.label_ids.filter((label) => label !== swimlane.from_label_id && label !== swimlane.to_label_id), ...(swimlane.to_label_id ? [swimlane.to_label_id] : [])];
  const lane = tasks.filter((each) => each.lane_id === laneId && each.id !== id).sort((a, b) => a.sort_order - b.sort_order);
  lane.splice(index, 0, moved);
  const places = new Map(lane.map((each, place) => [each.id, { ...each, sort_order: place }]));
  return tasks.map((each) => places.get(each.id) ?? each);
}

export const useModel = create<State>((set, get) => {
  /** The hidden sidebar comes back for what opens in it. */
  function showSidebar() {
    if (get().sidebarHidden) get().toggleSidebar();
  }

  /** `projectId` is the project the work changes: the open one, or null for none in particular. */
  async function attempt<T>(work: () => Promise<T>, projectId = openId()): Promise<T | undefined> {
    try {
      const result = await work();
      if (get().error) set({ error: null });
      return result;
    } catch (failure) {
      show(failure);
      get().noteRefusal(failure, projectId);
    }
  }

  const openId = () => (get().home ? null : get().projectId);

  function show(failure: unknown) {
    // The sign-in form says it better.
    if (failure instanceof StoreError && failure.kind === "signed_out") return;
    set({ error: failure instanceof Error ? failure.message : String(failure) });
  }

  /**
   * Changes shown before the store has answered. What is read while one is on its way may be from
   * before it, so it isn't shown; it is read again (`late`) when the last one has arrived.
   */
  const writes = { running: 0, count: 0, late: false };
  async function writing<T>(work: () => Promise<T>): Promise<T> {
    writes.running++;
    writes.count++;
    try {
      return await work();
    } finally {
      writes.running--;
      if (writes.running === 0 && writes.late) {
        writes.late = false;
        void get().reload();
      }
    }
  }

  const polls = { running: false, asked: false };

  /** Counts reads, so an answer that arrives after a newer one, or for a page left since, is dropped. */
  const reads = { started: 0, shown: 0 };
  /** The error on show is a failed read's, which the next good one takes back. */
  let readFailed = false;

  async function readPage() {
    const turn = ++reads.started;
    const change = writes.count;
    const workspace = get().workspaces?.current;
    const version = await backend.dataVersion();
    const projects = await backend.projects();
    const { home } = get();
    if (workspace !== get().workspaces?.current) return;
    // Deleted, archived or closed to this user elsewhere: another project shows instead.
    if (!home && get().projectId && !projects.some((project) => project.id === get().projectId)) {
      set({ projects, projectId: projects[0]?.id ?? null, selectedId: null, filters: NO_FILTERS });
    }
    const id = get().projectId;
    const current = () => {
      if (turn < reads.shown || workspace !== get().workspaces?.current || home !== get().home || (!home && id !== get().projectId)) return false;
      if (writes.running > 0 || change !== writes.count) {
        if (writes.running > 0) writes.late = true;
        else void get().reload();
        return false;
      }
      reads.shown = turn;
      return true;
    };
    if (home) {
      const everything = (await Promise.all(projects.map((project) => backend.tasks(project.id)))).flat();
      if (current()) set({ projects, everything, version });
      return;
    }
    if (!id) {
      if (current()) set({ projects, version });
      return;
    }
    const [lanes, tasks, labels, modules, blocked, pins] = await Promise.all([
      backend.lanes(id),
      backend.tasks(id),
      backend.labels(id),
      backend.modules(id),
      backend.blockedTaskIds(id),
      backend.pins(id),
    ]);
    const archived = get().view === "archived" ? await backend.archivedTasks(id) : [];
    if (!current()) return;
    // A filter by a label or module that's gone would hide everything with nothing to clear it.
    const { filters } = get();
    const known = filters.labels.filter((label) => labels.some((each) => each.id === label));
    const module = filters.module && filters.module !== "none" && !modules.some((each) => each.id === filters.module) ? null : filters.module;
    if (known.length !== filters.labels.length || module !== filters.module) set({ filters: { ...filters, labels: known, module } });
    set({
      archived,
      projects,
      lanes: [...lanes].sort((a, b) => a.sort_order - b.sort_order),
      tasks,
      blocked,
      pins: [...pins].sort((a, b) => a.sort_order - b.sort_order),
      labels: [...labels].sort((a, b) => a.sort_order - b.sort_order),
      modules: [...modules].sort((a, b) => a.sort_order - b.sort_order),
      version,
    });
  }

  /** Reads the page again. An error a change left stays, so a refusal isn't gone at once. */
  async function refresh() {
    await readPage();
    if (readFailed) set({ error: null });
    readFailed = false;
  }

  /** Saves what is being typed, in the panel or in place, before another workspace opens. */
  async function leavePage() {
    set({ selectedId: null, presentation: null, projectDraft: null, renamingProjectId: null });
    await new Promise((painted) => window.setTimeout(painted));
    await edits;
  }
  const NOTHING = { projects: [], projectId: null, lanes: [], tasks: [], labels: [], modules: [], pins: [], blocked: [], everything: [], archived: [], selectedId: null, version: null, readOnly: [], filters: NO_FILTERS };

  /** For what is tried again every second: a real failure shows on the next action. */
  async function attemptQuietly(work: () => Promise<void>) {
    try {
      await work();
    } catch {
      // The next tick tries again.
    }
  }

  /** The loaded work items: the open project's, or every project's on Home. */
  const loaded = () => (get().home ? get().everything : get().tasks);
  const projectOf = (taskId: string) => loaded().find((task) => task.id === taskId)?.project_id ?? null;
  const setLoaded = (tasks: Task[]) => set(get().home ? { everything: tasks } : { tasks });

  async function loadWorkspace() {
    const list = await workspaces.list();
    set({ workspaces: list, connectors: [], connectorsAt: null });
    if (!list.current) {
      set(NOTHING);
      return;
    }
    const projects = await backend.projects();
    // Another one opened while this one was read.
    if (get().workspaces?.current !== list.current) return;
    const wanted = get().projectId ?? remembered.project();
    const projectId = projects.find((p) => p.id === wanted)?.id ?? projects[0]?.id ?? null;
    set({ projects, projectId });
    await get().reload();
    if (desktop && get().settings.automaticBackups) get().backupIfDue();
  }

  return {
    me: null,
    gate: server ? { kind: "starting" } : null,
    offline: false,
    members: [],
    readOnly: [],
    refusals: 0,
    workspaces: null,
    projects: [],
    projectId: null,
    lanes: [],
    tasks: [],
    labels: [],
    modules: [],
    view: remembered.view(),
    home: loadSettings().openAt === "home" || (loadSettings().openAt === "last" && read("place") === "home"),
    everything: [],
    sidebarHidden: read("sidebarHidden") === "true",
    fullScreen: false,
    projectDraft: null,
    pins: [],
    folded: (read("folded") ?? "").split(",").filter(Boolean),
    sidebarWidth: Math.min(320, Math.max(210, Number(read("sidebarWidth")) || 240)),
    lastBackup: null,
    archived: [],
    selectedId: null,
    renamingProjectId: null,
    blocked: [],
    settings: (() => {
      const settings = loadSettings();
      applySettings(settings);
      reducedTransparency.addEventListener("change", () => applySettings(get().settings));
      return settings;
    })(),
    display: remembered.display(),
    filters: NO_FILTERS,
    presentation: null,
    error: null,
    version: null,
    connectors: [],
    connectorsRun: false,
    connectorsAt: null,
    putOff: [],

    may: (what, projectId) => may(get(), what, projectId ?? get().projectId),

    noteRefusal: (failure, projectId = openId()) => {
      if (!(failure instanceof StoreError) || failure.kind !== "forbidden") return;
      const { readOnly, refusals } = get();
      set({ refusals: refusals + 1, readOnly: projectId && !readOnly.includes(projectId) ? [...readOnly, projectId] : readOnly });
    },

    loadConnectors: async () => {
      if (!desktop) return;
      const { connectors } = desktop;
      await attemptQuietly(async () => set({ connectors: await connectors.list() }));
    },

    pollConnectors: () =>
      attemptQuietly(async () => {
        if (!desktop) return;
        const { connectors } = desktop;
        const { runs, generation } = await connectors.poll();
        if (runs !== get().connectorsRun) set({ connectorsRun: runs });
        // Read after the generation: a change in between only means one more load.
        if (generation !== get().connectorsAt) set({ connectors: await connectors.list(), connectorsAt: generation });
        if (get().presentation) return;
        const asking = get().connectors.find((each) => each.question && !each.running && !get().putOff.includes(questionKey(each)));
        if (asking) set({ presentation: { kind: "connectorQuestion", id: asking.id } });
      }),

    runAllConnectors: () =>
      attempt(async () => {
        for (const each of get().connectors.filter(readyToRun)) await desktop?.connectors.runNow(each.id);
      }).then(() => undefined),

    answerConnector: async (id, action) => {
      try {
        const answer = await desktop!.connectors.runAction(id, action, null);
        return answer.ok ? null : answer.message;
      } catch (failure) {
        return failure instanceof Error ? failure.message : String(failure);
      } finally {
        await get().loadConnectors();
      }
    },

    putOffQuestion: (connector) => set({ putOff: [...get().putOff, questionKey(connector)] }),

    start: () => attempt(loadWorkspace).then(() => undefined),

    createWorkspace: (name) =>
      attempt(async () => {
        await workspaces.create(name);
        await leavePage();
        set(NOTHING);
        await loadWorkspace();
      }, null).then(() => undefined),

    openWorkspace: (id) =>
      attempt(async () => {
        await leavePage();
        await workspaces.open(id);
        set(NOTHING);
        await loadWorkspace();
      }, null).then(() => undefined),

    retryLaunch: () =>
      attempt(async () => {
        await workspaces.retry();
        await loadWorkspace();
      }).then(() => undefined),

    chooseFolder: (current) => attempt(() => desktop!.machine.pickPath(true, current)).then((path) => path ?? null),

    openProject: async (id) => {
      write("project", id);
      write("place", "project");
      const same = !get().home && get().projectId === id;
      // Opening a project leaves the New Project form, which cancels it.
      set({ projectId: id, projectDraft: null, home: false, renamingProjectId: null, error: null, ...(same ? {} : { selectedId: null, filters: NO_FILTERS }) });
      await get().reload();
    },

    goHome: async () => {
      write("place", "home");
      set({ home: true, selectedId: null, renamingProjectId: null, filters: NO_FILTERS, error: null });
      await get().reload();
    },

    stepProject: (by) => {
      const { projects, projectId, home, projectDraft } = get();
      if (projects.length === 0) return;
      const at = home || projectDraft ? (by === 1 ? -1 : 0) : projects.findIndex((p) => p.id === projectId);
      get().openProject(projects[(at + by + projects.length) % projects.length].id);
    },

    openTask: async (task) => {
      if (get().home || get().projectId !== task.project_id) await get().openProject(task.project_id);
      if (get().view !== "board") get().setView("board");
      set({ selectedId: task.id, filters: NO_FILTERS });
    },

    openModule: async (module) => {
      if (get().home || get().projectId !== module.project_id) await get().openProject(module.project_id);
      set({ filters: { ...NO_FILTERS, module: module.id } });
      if (get().view !== "board") get().setView("board");
    },

    toggleSidebar: () => {
      write("sidebarHidden", String(!get().sidebarHidden));
      set({ sidebarHidden: !get().sidebarHidden });
    },

    setSidebarWidth: (width) => {
      const clamped = Math.round(Math.min(320, Math.max(210, width)));
      write("sidebarWidth", String(clamped));
      set({ sidebarWidth: clamped });
    },

    backupNow: () =>
      attempt(async () => {
        const path = await desktop!.machine.backupNow();
        set({ lastBackup: path });
      }).then(() => undefined),

    // Quiet: a backup that isn't due does nothing, and one that fails shows as the error.
    backupIfDue: () =>
      attempt(async () => {
        const path = await desktop?.machine.backupIfDue();
        if (path) set({ lastBackup: path });
      }).then(() => undefined),

    reload: async () => {
      try {
        await refresh();
      } catch (failure) {
        readFailed = true;
        show(failure);
      }
    },

    // Once a second, as the Mac app does, and at once when the team server says so: reload when
    // something else wrote. One at a time; a change that comes meanwhile is looked at after it.
    poll: async () => {
      if (!get().workspaces?.current || get().version === null || get().gate) return;
      void get().pollConnectors();
      polls.asked = true;
      if (polls.running) return;
      polls.running = true;
      try {
        while (polls.asked) {
          polls.asked = false;
          if ((await backend.dataVersion()) !== get().version) await refresh();
        }
      } catch {
        // The next tick tries again; a real failure shows on the next action.
      }
      polls.running = false;
    },

    setView: (view) => {
      if (view !== "archived") write("view", view);
      const same = !get().home && get().view === view;
      if (get().home) write("place", "project");
      set({ view, home: false, error: null, ...(same ? {} : { selectedId: null }) });
      get().reload();
    },
    select: (id) => set({ selectedId: id }),
    present: (presentation) => set(presentation ? { presentation, error: null } : { presentation }),
    setDisplay: (display) => {
      write("display", JSON.stringify(display));
      set({ display });
    },
    setFilters: (filters) => set({ filters }),
    setSettings: (settings) => {
      saveSettings(settings);
      applySettings(settings);
      set({ settings });
    },

    createTaskFrom: async (draft) => {
      const created = await attempt(async () => {
        const task = await backend.createTask(draft.laneId, draft.title, get().settings.newTaskPosition === "top");
        await backend.updateTask({
          ...task,
          notes: draft.notes,
          priority: draft.priority,
          kind: draft.kind,
          module_id: draft.moduleId,
          due_date: draft.dueDate,
          commit_id: draft.commitId,
        });
        if (draft.labelIds.length) await backend.setTaskLabels(task.id, draft.labelIds);
        return task;
      });
      await get().reload();
      return created !== undefined;
    },

    addTask: async (laneId, title) => {
      const module = get().filters.module;
      const created = await attempt(async () => {
        const task = await backend.createTask(laneId, title, get().settings.newTaskPosition === "top");
        // An item made while the board shows one module belongs to it.
        if (module && module !== "none") await backend.updateTask({ ...task, module_id: module });
        return task;
      });
      await get().reload();
      return created !== undefined;
    },

    exportData: (projectId) =>
      attempt(async () => {
        const project = get().projects.find((p) => p.id === projectId);
        const day = new Date().toISOString().slice(0, 10);
        const suggested = project ? `OpenBoard ${project.name} ${day}.json` : `OpenBoard ${day}.json`;
        const saved = await dataFiles.exportFile(projectId, suggested);
        if (saved) set({ presentation: { kind: "message", title: "Exported", message: saved } });
      }, null).then(() => undefined),

    importData: () =>
      attempt(async () => {
        const path = await dataFiles.pickImportFile();
        if (path) set({ presentation: { kind: "importChoice", path } });
      }, null).then(() => undefined),

    finishImport: (path, mode) =>
      attempt(async () => {
        const summary = await dataFiles.importFile(path, mode);
        set({ projectId: null });
        await loadWorkspace();
        const counts = `${summary.projects} project${summary.projects === 1 ? "" : "s"} and ${summary.tasks} work item${summary.tasks === 1 ? "" : "s"}`;
        set({
          presentation: {
            kind: "message",
            title: "Imported",
            message: summary.backup ? `Imported ${counts}. The data it replaced is saved in ${summary.backup}.` : `Imported ${counts}.`,
          },
        });
      }, null).then(() => undefined),

    createTask: (laneId) => {
      if (get().projectId) set({ presentation: { kind: "newTask", laneId } });
    },

    moveTask: (id, laneId, index, swimlane) =>
      attempt(async () => {
        const before = loaded();
        // The board already shows the drop; the store's answer and a reload settle the order.
        const shown = dropped(before, id, laneId, index, swimlane ?? null, get().lanes);
        setLoaded(shown);
        try {
          await writing(() => (swimlane ? backend.moveTaskToSwimlane(id, laneId, index, swimlane) : backend.moveTask(id, laneId, index)));
        } catch (failure) {
          if (loaded() === shown) setLoaded(before);
          await get().reload();
          throw failure;
        }
        await get().reload();
      }, projectOf(id)).then(() => undefined),

    saveTaskFrom: async (opened, draft) => {
      const saved = await attempt(async () => {
        const { id } = opened;
        if (!get().tasks.some((each) => each.id === id)) throw new Error("This work item was archived, moved or deleted elsewhere, so it can't be saved. Copy what you typed before you close.");
        // The lane first: a move into another lane type changes the status.
        if (opened.lane_id !== draft.laneId) await backend.moveTask(id, draft.laneId, 0);
        await backend.updateTaskFrom(opened, {
          ...opened,
          title: draft.title,
          notes: draft.notes,
          priority: draft.priority,
          kind: draft.kind,
          module_id: draft.moduleId,
          due_date: draft.dueDate,
          commit_id: draft.commitId,
        });
        const same = draft.labelIds.length === opened.label_ids.length && draft.labelIds.every((label) => opened.label_ids.includes(label));
        if (!same) await backend.setTaskLabels(id, draft.labelIds);
        return true;
      });
      await get().reload();
      return saved === true;
    },

    pinItem: (kind, itemId) =>
      attempt(async () => {
        await backend.pinItem(kind, itemId);
        await get().reload();
      }).then(() => undefined),

    unpinItem: (kind, itemId) =>
      attempt(async () => {
        await backend.unpinItem(kind, itemId);
        await get().reload();
      }).then(() => undefined),

    movePin: (pin, by) =>
      attempt(async () => {
        const index = get().pins.findIndex((each) => each.id === pin.id) + by;
        if (index < 0 || index >= get().pins.length) return;
        await backend.movePin(pin.id, index);
        await get().reload();
      }).then(() => undefined),

    movePinTo: async (id, index) => {
      const pins = reordered(get().pins, id, index);
      if (!pins) return;
      // Shown at the drop; the store's order, or the old one when it refused, comes with the reload.
      set({ pins });
      await attempt(() => writing(() => backend.movePin(id, index)));
      await get().reload();
    },

    toggleSection: (section) => {
      const folded = get().folded.includes(section) ? get().folded.filter((each) => each !== section) : [...get().folded, section];
      write("folded", folded.join(","));
      set({ folded });
    },

    editTask: (id, patch, known) =>
      attempt(async () => {
        const base = loaded().find((task) => task.id === id) ?? known;
        if (!base) return false;
        const edited = { ...base, ...patch };
        setLoaded(loaded().map((task) => (task.id === id ? edited : task)));
        // One write at a time: store calls run on a thread pool and could otherwise land out of
        // order. Each sends only what it changed, so an agent's edit to another field stays.
        const write = edits.then(() =>
          writing(async () => {
            const saved = await backend.updateTaskFrom(base, edited);
            setLoaded(loaded().map((task) => (task.id === id ? { ...saved, ...pendingFields(task, edited) } : task)));
          }),
        );
        edits = write.catch(() => undefined);
        try {
          await write;
        } catch (failure) {
          // Not saved: the fields go back, unless something newer is in them.
          const undone = Object.fromEntries(Object.keys(patch).map((field) => [field, base[field]]));
          setLoaded(loaded().map((task) => (task.id === id ? { ...task, ...undone, ...pendingFields(task, edited) } : task)));
          await get().reload();
          throw failure;
        }
        return true;
      }, known?.project_id ?? projectOf(id)).then((saved) => saved === true),

    setTaskLabels: (task, labelIds) =>
      attempt(async () => {
        // Shown at once, so a second quick change builds on this one.
        setLoaded(loaded().map((each) => (each.id === task.id ? { ...each, label_ids: labelIds } : each)));
        try {
          await writing(() => backend.setTaskLabels(task.id, labelIds));
        } catch (failure) {
          setLoaded(loaded().map((each) => (each.id === task.id && each.label_ids === labelIds ? { ...each, label_ids: task.label_ids } : each)));
          await get().reload();
          throw failure;
        }
        await get().reload();
      }, task.project_id).then(() => undefined),

    archiveTask: (id) =>
      attempt(async () => {
        await backend.archiveTask(id);
        if (get().selectedId === id) set({ selectedId: null });
        await get().reload();
      }).then(() => undefined),

    deleteTask: (task) => {
      const remove = async () => {
        await attempt(() => backend.deleteTask(task.id));
        if (get().selectedId === task.id) set({ selectedId: null });
        await get().reload();
      };
      // Archived items always ask: they are on their way out, and nothing else shows them.
      if (!get().settings.confirmDelete && !task.archived_at) {
        remove();
        return;
      }
      const key = get().projects.find((p) => p.id === task.project_id)?.key ?? "";
      set({
        presentation: {
          kind: "confirm",
          title: `Delete ${key}-${task.number}?`,
          message: "It is deleted for good, with its History. Archive keeps it out of sight instead.",
          action: "Delete",
          confirm: remove,
        },
      });
    },

    releaseTask: (task) =>
      attempt(async () => {
        await backend.releaseTask(task.id, task.agent);
        await get().reload();
      }).then(() => undefined),

    restoreTask: (id) =>
      attempt(async () => {
        await backend.restoreTask(id);
        await get().reload();
      }).then(() => undefined),

    renameTask: (task) => {
      const key = get().projects.find((p) => p.id === task.project_id)?.key ?? "";
      set({
        presentation: {
          kind: "prompt",
          title: `Rename ${key}-${task.number}`,
          label: "Title",
          initial: task.title,
          action: "Rename",
          submit: async (title) => void (await get().editTask(task.id, { title })),
        },
      });
    },

    stepTaskLane: async (id, by) => {
      const task = get().tasks.find((each) => each.id === id);
      if (!task) return;
      const lanes = get().lanes;
      const next = lanes[lanes.findIndex((lane) => lane.id === task.lane_id) + by];
      if (next) await get().moveTask(id, next.id, 0);
    },

    markDone: async (id) => {
      const task = get().tasks.find((each) => each.id === id);
      const done = get().lanes.find((lane) => lane.status === "done");
      if (task && done && task.lane_id !== done.id) await get().moveTask(id, done.id, 0);
    },

    openExternal: (target) => attempt(() => (isWebLink(target) ? shell.openUrl(target.trim()) : shell.revealPath(target))).then(() => undefined),
    openCommit: async (task) => {
      await attempt(async () => {
        if (!task.commit_id || !desktop) return;
        const commit = await backend.commitDetails(task.project_id, task.commit_id);
        const destination = get().settings.commitDestination;
        if (destination === "gitnav") await desktop.machine.openGitNav(commit.repository, commit.id);
        else if (destination === "github") {
          if (!commit.github_url) throw new Error("This repository has no GitHub origin. Choose OpenBoard in Settings to view the local commit.");
          await shell.openUrl(commit.github_url);
        } else if (!get().presentation) {
          // Something opened while Git was reading stays.
          set({ presentation: { kind: "commit", commit } });
        }
      });
    },
    showDataFile: () => attempt(() => desktop!.machine.showDataFile()).then(() => undefined),
    showBackups: () => attempt(() => desktop!.machine.showBackups()).then(() => undefined),

    newProject: () => {
      showSidebar();
      const color = DRAFT_COLORS[get().projects.length % DRAFT_COLORS.length];
      const blank: Project = { id: DRAFT_ID, name: "", key: "", archived: false, sort_order: 0, color, notes: "", icon: "", theme_colors: [], theme_mode: "auto", theme_intensity: 50, theme_grain: 0 };
      set({ projectDraft: get().projectDraft ?? blank, presentation: null });
    },

    editProjectDraft: (patch) => {
      const draft = get().projectDraft;
      // What Create was refused for may be what changed.
      if (draft) set({ projectDraft: { ...draft, ...patch }, error: null });
    },

    cancelNewProject: () => set({ projectDraft: null, error: null }),

    createProject: async () => {
      const draft = get().projectDraft;
      if (!draft?.name.trim()) return false;
      const project = await attempt(async () => {
        const made = await backend.createProjectFrom({
          name: draft.name.trim(),
          key: draft.key.trim(),
          icon: draft.icon,
          color: draft.color,
          theme_colors: draft.theme_colors ?? [],
          theme_mode: draft.theme_mode ?? "auto",
          theme_intensity: draft.theme_intensity ?? 50,
          theme_grain: draft.theme_grain ?? 0,
        });
        set({ projects: await backend.projects() });
        return made;
      }, null);
      if (!project) return false;
      await get().openProject(project.id);
      return true;
    },

    toggleProjectList: () => {
      const open = get().presentation?.kind === "projectList";
      if (!open) showSidebar();
      set({ presentation: open ? null : { kind: "projectList" } });
    },

    moveProject: (id, by) =>
      attempt(async () => {
        const index = get().projects.findIndex((p) => p.id === id) + by;
        if (index < 0 || index >= get().projects.length) return;
        await backend.moveProject(id, index);
        set({ projects: await backend.projects() });
      }, null).then(() => undefined),

    moveProjectTo: async (id, index) => {
      const projects = reordered(get().projects, id, index);
      if (!projects) return;
      set({ projects });
      await attempt(() => writing(() => backend.moveProject(id, index)), null);
      await get().reload();
    },

    renameProject: (chosen) => {
      const project = chosen ?? get().projects.find((p) => p.id === get().projectId);
      if (!project) return;
      if (!get().home && project.id === get().projectId) return set({ renamingProjectId: project.id, presentation: null });
      set({
        presentation: {
          kind: "prompt",
          title: "Rename project",
          label: "Name",
          initial: project.name,
          action: "Rename",
          submit: (name) => attempt(() => backend.renameProject(project.id, name), project.id).then(() => get().reload()),
        },
      });
    },

    finishRenamingProject: async (name) => {
      const id = get().renamingProjectId;
      set({ renamingProjectId: null });
      if (!id || !name) return;
      await attempt(async () => {
        await backend.renameProject(id, name);
        await get().reload();
      });
    },

    setProjectIcon: async (id, icon) => {
      if (id === DRAFT_ID) return get().editProjectDraft({ icon });
      await attempt(async () => {
        // The newest copy: saving a project saves every field of it.
        const project = (await backend.projects()).find((each) => each.id === id);
        if (project && project.icon !== icon) await backend.updateProject({ ...project, icon });
        await get().reload();
      }, id);
    },

    archiveProject: (chosen) => {
      const project = chosen ?? get().projects.find((p) => p.id === get().projectId);
      if (!project) return;
      set({
        presentation: {
          kind: "confirm",
          title: `Archive ${project.name}?`,
          message: "The project leaves the sidebar with all its work items. Nothing is deleted.",
          action: "Archive",
          confirm: async () => {
            await attempt(() => backend.setProjectArchived(project.id, true), project.id);
            if (get().projectId === project.id) set({ projectId: null });
            await loadWorkspace();
          },
        },
      });
    },

    restoreProject: (id) =>
      attempt(async () => {
        await backend.setProjectArchived(id, false);
        await get().reload();
      }, id).then(() => undefined),

    deleteProject: (project) =>
      set({
        presentation: {
          kind: "confirm",
          title: `Delete ${project.name}?`,
          message: "The project is deleted for good with its lanes, labels, modules and every work item. Archive it to keep them.",
          action: "Delete project",
          confirm: async () => {
            await attempt(() => backend.deleteProject(project.id), null);
            if (get().projectId === project.id) set({ projectId: null });
            await loadWorkspace();
          },
        },
      }),

    saveProjectSettings: async (project, labels, newLabel, repository) => {
      const saved = await attempt(() => backend.saveProjectSettings(project, labels, newLabel, repository));
      if (saved) await get().reload();
      return saved !== undefined;
    },

    moveLane: (lane, by) =>
      attempt(async () => {
        const board = get().lanes.filter((other) => other.status !== "backlog");
        const index = board.findIndex((other) => other.id === lane.id) + by;
        if (index < 0 || index >= board.length) return;
        await backend.moveLane(lane.id, index);
        await get().reload();
      }).then(() => undefined),

    createLabel: (name, color) =>
      attempt(async () => {
        const id = get().projectId;
        if (!id) return undefined;
        const label = await backend.createLabel(id, name, color);
        await get().reload();
        return label;
      }),

    updateLabel: (label) =>
      attempt(async () => {
        await backend.updateLabel(label);
        await get().reload();
      }).then(() => undefined),

    deleteLabel: (label) => {
      const count = get().tasks.filter((task) => task.label_ids.includes(label.id)).length;
      set({
        presentation: {
          kind: "confirm",
          title: `Delete the label ${label.name}?`,
          message: count ? `It comes off ${count} work item${count === 1 ? "" : "s"}.` : "No work item has it.",
          action: "Delete label",
          confirm: async () => {
            await attempt(() => backend.deleteLabel(label.id));
            const { filters } = get();
            set({ filters: { ...filters, labels: filters.labels.filter((id) => id !== label.id) } });
            await get().reload();
          },
        },
      });
    },

    saveModule: async (module, name, description) => {
      const id = get().projectId;
      if (!id) return false;
      const saved = await attempt(() => (module ? backend.updateModule({ ...module, name, description }) : backend.createModule(id, name, description)));
      if (saved) await get().reload();
      return saved !== undefined;
    },

    deleteModule: (module) => {
      const count = get().tasks.filter((task) => task.module_id === module.id).length;
      set({
        presentation: {
          kind: "confirm",
          title: `Delete the module ${module.name}?`,
          message: count ? `Its ${count} work item${count === 1 ? " stays" : "s stay"} and leave${count === 1 ? "s" : ""} the module.` : "It has no work items.",
          action: "Delete module",
          confirm: async () => {
            await attempt(() => backend.deleteModule(module.id));
            if (get().filters.module === module.id) set({ filters: { ...get().filters, module: null } });
            await get().reload();
          },
        },
      });
    },

    newLane: () => {
      const id = get().projectId;
      if (!id) return;
      set({
        presentation: {
          kind: "prompt",
          title: "New lane",
          label: "Name",
          initial: "",
          action: "Add lane",
          submit: (name) => attempt(() => backend.createLane(id, name, "doing")).then(() => get().reload()),
        },
      });
    },

    renameLane: (lane) =>
      set({
        presentation: {
          kind: "prompt",
          title: "Rename lane",
          label: "Name",
          initial: lane.name,
          action: "Rename",
          submit: (name) => attempt(() => backend.renameLane(lane.id, name)).then(() => get().reload()),
        },
      }),

    setLaneStatus: (lane, status) =>
      attempt(async () => {
        await backend.setLaneStatus(lane.id, status);
        await get().reload();
      }).then(() => undefined),

    deleteLane: async (lane) => {
      const target = await attempt(() => backend.laneReceivingTasks(lane.id));
      const count = get().tasks.filter((task) => task.lane_id === lane.id).length;
      if (!target) return;
      set({
        presentation: {
          kind: "confirm",
          title: `Delete the lane ${lane.name}?`,
          message: count ? `Its ${count} work item${count === 1 ? " moves" : "s move"} to ${target.name}.` : "It has no work items.",
          action: "Delete lane",
          confirm: () => attempt(() => backend.deleteLane(lane.id, target.id)).then(() => get().reload()),
        },
      });
    },
  };
});

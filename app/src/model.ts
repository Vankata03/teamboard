import { create } from "zustand";
import { Backend, TauriBackend, TauriWorkspaces, Workspaces } from "./backend/backend";
import { Label, Lane, Module, Project, Task, WorkspaceList } from "./backend/types";

// App state, like the Mac app's AppModel: the loaded arrays are written only here, and every store
// call goes through `attempt`, so a failure shows as `error` instead of being lost.

export type View = "board" | "list";

/** One thing open over the window at a time; opening one closes the rest. */
export type Presentation = null | { kind: "addWorkspace" };

interface State {
  workspaces: WorkspaceList | null;
  projects: Project[];
  projectId: string | null;
  lanes: Lane[];
  tasks: Task[];
  labels: Label[];
  modules: Module[];
  view: View;
  selectedId: string | null;
  presentation: Presentation;
  error: string | null;
  /** The store's `data_version` at the last load, to notice writes from agents and the command. */
  version: number | null;

  start(): Promise<void>;
  createLocalWorkspace(name: string): Promise<void>;
  openWorkspace(id: string): Promise<void>;
  openProject(id: string): Promise<void>;
  reload(): Promise<void>;
  poll(): Promise<void>;
  setView(view: View): void;
  select(id: string | null): void;
  present(presentation: Presentation): void;
  createTask(): Promise<void>;
  moveTask(id: string, laneId: string, index: number): Promise<void>;
  saveTask(task: Task): Promise<void>;
  setTaskLabels(task: Task, labelIds: string[]): Promise<void>;
}

export const backend: Backend = new TauriBackend();
export const workspaces: Workspaces = new TauriWorkspaces();

const remembered = {
  view: (): View => (read("view") === "list" ? "list" : "board"),
  project: (): string | null => read("project"),
};

function read(key: string): string | null {
  try {
    return localStorage.getItem(`openboard.${key}`);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(`openboard.${key}`, value);
  } catch {
    // A setting that isn't kept is no reason to fail.
  }
}

export const useModel = create<State>((set, get) => {
  async function attempt<T>(work: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await work();
      if (get().error) set({ error: null });
      return result;
    } catch (failure) {
      set({ error: failure instanceof Error ? failure.message : String(failure) });
    }
  }

  async function loadWorkspace() {
    const list = await workspaces.list();
    set({ workspaces: list });
    if (!list.current) {
      set({ projects: [], projectId: null, lanes: [], tasks: [], labels: [], modules: [], selectedId: null, version: null });
      return;
    }
    const projects = await backend.projects();
    const wanted = get().projectId ?? remembered.project();
    const projectId = projects.find((p) => p.id === wanted)?.id ?? projects[0]?.id ?? null;
    set({ projects, projectId });
    await get().reload();
  }

  return {
    workspaces: null,
    projects: [],
    projectId: null,
    lanes: [],
    tasks: [],
    labels: [],
    modules: [],
    view: remembered.view(),
    selectedId: null,
    presentation: null,
    error: null,
    version: null,

    start: () => attempt(loadWorkspace).then(() => undefined),

    createLocalWorkspace: (name) =>
      attempt(async () => {
        await workspaces.createLocal(name);
        set({ projectId: null, presentation: null });
        await loadWorkspace();
      }).then(() => undefined),

    openWorkspace: (id) =>
      attempt(async () => {
        await workspaces.open(id);
        set({ projectId: null, selectedId: null });
        await loadWorkspace();
      }).then(() => undefined),

    openProject: async (id) => {
      write("project", id);
      set({ projectId: id, selectedId: null });
      await get().reload();
    },

    reload: () =>
      attempt(async () => {
        const version = await backend.dataVersion();
        const projects = await backend.projects();
        const id = get().projectId;
        if (!id) {
          set({ projects, version });
          return;
        }
        const [lanes, tasks, labels, modules] = await Promise.all([backend.lanes(id), backend.tasks(id), backend.labels(id), backend.modules(id)]);
        set({
          projects,
          lanes: [...lanes].sort((a, b) => a.sort_order - b.sort_order),
          tasks,
          labels: [...labels].sort((a, b) => a.sort_order - b.sort_order),
          modules: [...modules].sort((a, b) => a.sort_order - b.sort_order),
          version,
        });
      }).then(() => undefined),

    // Once a second, as the Mac app does: reload when another connection wrote.
    poll: async () => {
      const { workspaces: list, version } = get();
      if (!list?.current || version === null) return;
      try {
        if ((await backend.dataVersion()) !== version) await get().reload();
      } catch {
        // The next tick tries again; a real failure shows on the next action.
      }
    },

    setView: (view) => {
      write("view", view);
      set({ view });
    },
    select: (id) => set({ selectedId: id }),
    present: (presentation) => set({ presentation }),

    createTask: () =>
      attempt(async () => {
        const { lanes } = get();
        const lane = lanes.find((l) => l.status === "todo") ?? lanes[0];
        if (!lane) return;
        const task = await backend.createTask(lane.id, "New work item", true);
        await get().reload();
        set({ selectedId: task.id });
      }).then(() => undefined),

    moveTask: (id, laneId, index) =>
      attempt(async () => {
        // The board already shows the drop; the store's answer and a reload settle the order.
        set({ tasks: get().tasks.map((task) => (task.id === id ? { ...task, lane_id: laneId } : task)) });
        await backend.moveTask(id, laneId, index);
        await get().reload();
      }).then(() => undefined),

    saveTask: (task) =>
      attempt(async () => {
        const saved = await backend.updateTask(task);
        set({ tasks: get().tasks.map((other) => (other.id === saved.id ? saved : other)) });
      }).then(() => undefined),

    setTaskLabels: (task, labelIds) =>
      attempt(async () => {
        await backend.setTaskLabels(task.id, labelIds);
        await get().reload();
      }).then(() => undefined),
  };
});

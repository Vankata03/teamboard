import { invoke } from "@tauri-apps/api/core";
import { Label, Lane, Module, Project, SearchResults, StoreError, Task, TaskChange, TaskStatus, Workspace, WorkspaceList } from "./types";

/**
 * Everything the screens read and write in the open workspace. Screens never know which
 * implementation they have: `TauriBackend` calls the local store in the desktop app; an
 * `HttpBackend` will call the team server from the browser (docs/architecture/PLAN.md, "The front
 * end"). Method names follow the store's own (`core/src/ffi.rs`).
 */
export interface Backend {
  /** Changes whenever another connection (an agent, the command) wrote to the store. */
  dataVersion(): Promise<number>;
  projects(): Promise<Project[]>;
  lanes(projectId: string): Promise<Lane[]>;
  tasks(projectId: string): Promise<Task[]>;
  labels(projectId: string): Promise<Label[]>;
  modules(projectId: string): Promise<Module[]>;
  createTask(laneId: string, title: string, atTop: boolean): Promise<Task>;
  updateTask(task: Task): Promise<Task>;
  /** Puts the task at `index` in the lane, counted without the task itself. */
  moveTask(id: string, laneId: string, index: number): Promise<Task>;
  setTaskLabels(taskId: string, labelIds: string[]): Promise<void>;
  archiveTask(id: string): Promise<Task>;
  restoreTask(id: string): Promise<Task>;
  archivedTasks(projectId: string): Promise<Task[]>;
  taskHistory(taskId: string): Promise<TaskChange[]>;
  /** Sets back the value a History entry set, as a new edit. */
  restoreChange(seq: number): Promise<void>;

  createProject(name: string): Promise<Project>;
  renameProject(id: string, name: string): Promise<Project>;
  setProjectArchived(id: string, archived: boolean): Promise<Project>;

  createLane(projectId: string, name: string, status: TaskStatus): Promise<Lane>;
  renameLane(id: string, name: string): Promise<Lane>;
  setLaneStatus(id: string, status: TaskStatus): Promise<Lane>;
  /** Deletes a lane; its tasks move to `moveTasksTo`. */
  deleteLane(id: string, moveTasksTo: string): Promise<void>;

  search(query: string, limit: number): Promise<SearchResults>;
}

/** The desktop app's workspaces. The browser has one workspace, its server's, and no such list. */
export interface Workspaces {
  list(): Promise<WorkspaceList>;
  createLocal(name: string): Promise<Workspace>;
  open(id: string): Promise<Workspace>;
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

export class TauriBackend implements Backend {
  private async call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const answer = await command<Answer>("store_call", { method, args });
    if ("error" in answer) throw new StoreError(answer.error.kind, answer.error.message);
    return answer.ok as T;
  }

  dataVersion() {
    return this.call<number>("data_version");
  }
  projects() {
    return this.call<Project[]>("projects", { include_archived: false });
  }
  lanes(projectId: string) {
    return this.call<Lane[]>("lanes", { project_id: projectId });
  }
  tasks(projectId: string) {
    return this.call<Task[]>("tasks", { project_id: projectId });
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
  moveTask(id: string, laneId: string, index: number) {
    return this.call<Task>("move_task", { id, lane_id: laneId, index });
  }
  async setTaskLabels(taskId: string, labelIds: string[]) {
    await this.call("set_task_labels", { task_id: taskId, label_ids: labelIds });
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
  renameProject(id: string, name: string) {
    return this.call<Project>("rename_project", { id, name });
  }
  setProjectArchived(id: string, archived: boolean) {
    return this.call<Project>("set_project_archived", { id, archived });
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
  async deleteLane(id: string, moveTasksTo: string) {
    await this.call("delete_lane", { id, move_tasks_to: moveTasksTo });
  }

  search(query: string, limit: number) {
    return this.call<SearchResults>("search", { query, limit });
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
}

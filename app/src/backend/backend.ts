import { invoke } from "@tauri-apps/api/core";
import { Label, Lane, Module, Project, StoreError, Task, Workspace, WorkspaceList } from "./types";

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

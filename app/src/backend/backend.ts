import { invoke } from "@tauri-apps/api/core";
import { Lane, Project, StoreError, Task } from "./types";

/**
 * Everything the screens read and write. Screens never know which implementation they have:
 * `TauriBackend` calls the local store in the desktop app; an `HttpBackend` will call the team
 * server from the browser (docs/architecture/PLAN.md, "The front end"). Method names follow the
 * store's own (`core/src/ffi.rs`).
 */
export interface Backend {
  projects(): Promise<Project[]>;
  lanes(projectId: string): Promise<Lane[]>;
  tasks(projectId: string): Promise<Task[]>;
  createTask(laneId: string, title: string, atTop: boolean): Promise<Task>;
  updateTask(task: Task): Promise<Task>;
  /** Puts the task at `index` in the lane, counted without the task itself. */
  moveTask(id: string, laneId: string, index: number): Promise<Task>;
}

type Answer = { ok: unknown } | { error: { kind: string; message: string } };

export class TauriBackend implements Backend {
  private async call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    const answer = await invoke<Answer>("store_call", { method, args });
    if ("error" in answer) throw new StoreError(answer.error.kind, answer.error.message);
    return answer.ok as T;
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
  createTask(laneId: string, title: string, atTop: boolean) {
    return this.call<Task>("create_task", { lane_id: laneId, title, at_top: atTop });
  }
  updateTask(task: Task) {
    return this.call<Task>("update_task", { task });
  }
  moveTask(id: string, laneId: string, index: number) {
    return this.call<Task>("move_task", { id, lane_id: laneId, index });
  }
}

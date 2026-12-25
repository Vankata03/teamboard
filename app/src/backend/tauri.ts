import { invoke } from "@tauri-apps/api/core";
import { AppIcons, BridgeBackend, CommandLine, Connectors, DataFiles, Machine, Shell, Workspaces } from "./backend";
import { CommandStatus, ConnectorAnswer, ConnectorInfo, ConnectorOption, ConnectorProject, ConnectorProposal, ImportSummary, StoreError, Workspace, WorkspaceList } from "./types";

// The desktop app's side of the interfaces in `backend.ts`: Tauri commands of the shell
// (`src-tauri/src/lib.rs`) over the local store.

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

export class TauriBackend extends BridgeBackend {
  protected call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return bridge<T>("store_call", method, args);
  }
  within() {
    return this;
  }
  dataVersion() {
    return this.call<number>("data_version");
  }
}

export class TauriDataFiles implements DataFiles {
  async exportFile(projectId: string | null, suggested: string) {
    const path = await command<string | null>("export_file", { projectId, suggested });
    return path && `Saved to ${path}`;
  }
  pickImportFile() {
    return command<string | null>("pick_import_file", {});
  }
  importFile(path: string, mode: "merge" | "replace") {
    return command<ImportSummary>("import_file", { path, mode });
  }
}

export class TauriMachine implements Machine {
  backupNow() {
    return command<string>("backup_now", {});
  }
  backupIfDue() {
    return command<string | null>("backup_if_due", {});
  }
  async openGitNav(repository: string, id: string) {
    await command("open_gitnav", { repository, id });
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

export class TauriWorkspaces implements Workspaces {
  list() {
    return command<WorkspaceList>("workspace_list", {});
  }
  create(name: string) {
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
  pathHint = "Show in its folder";
  async openUrl(url: string) {
    await command("open_url", { url });
  }
  async revealPath(path: string) {
    await command("reveal_path", { path });
  }
}

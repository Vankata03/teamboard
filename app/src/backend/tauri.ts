import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AppIcons, BridgeBackend, CommandLine, Connectors, DataFiles, Machine, Shell, Teams, Workspaces } from "./backend";
import { Device, Found, Grant, HostStatus, Invite, Me, Member, NewAccount, ProjectRole, RefusedChange, Role, ServerAddress, TeamState, Visit, CommandStatus, ConnectorAnswer, ConnectorInfo, ConnectorOption, ConnectorProject, ConnectorProposal, ImportSummary, StoreError, Workspace, WorkspaceList } from "./types";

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

async function bridge<T>(name: "store_call" | "connector_call" | "team_call", method: string, args: Record<string, unknown>): Promise<T> {
  const answer = await command<Answer>(name, { method, args });
  if ("error" in answer) throw new StoreError(answer.error.kind, answer.error.message);
  return answer.ok as T;
}

/** Hears an event of the shell's until the returned function is called. */
function hear<T>(event: string, tell: (payload: T) => void): () => void {
  const listening = listen<T>(event, ({ payload }) => tell(payload));
  listening.catch((error) => console.error(event, error));
  return () => void listening.then((stop) => stop(), () => undefined);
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
  readDrafts() {
    return command<string | null>("drafts_read", {});
  }
  async keepDrafts(texts: string | null) {
    await command("drafts_keep", { text: texts });
  }
  async forgetWorkspace(id: string) {
    await command("workspace_forget", { id });
  }
  whenClosing(save: () => Promise<boolean>) {
    const stop = hear("closing", async () => {
      const saved = await save().catch(() => false);
      await command("close_window", { saved }).catch(() => undefined);
    });
    void command("close_ready", {}).catch(() => undefined);
    return stop;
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

/** Every request to a server and every token stays in the shell. Calls about members mean the open workspace. */
export class TauriTeams implements Teams {
  private call<T = void>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    return bridge<T>("team_call", method, args);
  }

  look(link: string) {
    return this.call<Found>("look", { link });
  }
  signIn({ server, cert }: ServerAddress, email: string, password: string) {
    return this.call<Visit>("sign_in", { server, cert, email, password });
  }
  signUp({ server, cert }: ServerAddress, invite: string, account: NewAccount) {
    return this.call<Visit>("sign_up", { server, cert, invite, ...account });
  }
  setUp({ server, cert }: ServerAddress, account: Parameters<Teams["setUp"]>[1]) {
    return this.call<Visit>("set_up", { server, cert, ...account });
  }
  acceptInvite(visit: string, invite: string) {
    return this.call<Visit>("accept_invite", { visit, invite });
  }
  join(visit: string, workspaceId: string) {
    return this.call<Workspace>("join", { visit, workspace_id: workspaceId });
  }
  share(visit: string, name: string) {
    return this.call<Workspace>("share", { visit, name });
  }
  leaveVisit(visit: string) {
    return this.call("leave_visit", { visit });
  }

  hostStart(host: Parameters<Teams["hostStart"]>[0]) {
    return this.call<Workspace>("host_start", { ...host });
  }
  hostStatus() {
    return this.call<HostStatus>("host_status");
  }
  hostSet(change: Parameters<Teams["hostSet"]>[0]) {
    return this.call<HostStatus>("host_set", change);
  }

  signInAgain(password: string) {
    return this.call("sign_in_again", { password });
  }
  leave(keep: boolean, leaveTeam: boolean) {
    return this.call("leave", { keep, leave_team: leaveTeam });
  }
  syncNow() {
    return this.call("sync_now");
  }
  refused() {
    return this.call<RefusedChange[]>("refused");
  }
  clearRefused(ids: number[]) {
    return this.call("clear_refused", { ids });
  }

  state() {
    return command<TeamState | null>("team_state", {});
  }
  whenState(tell: (state: TeamState | null) => void) {
    return hear("team_state", tell);
  }
  takeLink() {
    return command<string | null>("team_link_take", {});
  }
  whenLink(tell: (link: string) => void) {
    return hear("team_link", tell);
  }

  me() {
    return this.call<Me>("me");
  }
  rename(name: string) {
    return this.call<Me>("rename", { name });
  }
  changePassword(current: string, password: string) {
    return this.call("change_password", { current, password });
  }
  devices() {
    return this.call<Device[]>("devices");
  }
  endDevice(id: string) {
    return this.call("end_device", { id });
  }
  renameWorkspace(_workspaceId: string, name: string) {
    return this.call("rename_workspace", { name });
  }
  members() {
    return this.call<Member[]>("members");
  }
  setRole(_workspaceId: string, userId: string, role: Role) {
    return this.call<Member>("set_role", { user_id: userId, role });
  }
  removeMember(_workspaceId: string, userId: string) {
    return this.call("remove_member", { user_id: userId });
  }
  grants() {
    return this.call<Grant[]>("grants");
  }
  setGrant(_workspaceId: string, userId: string, projectId: string, role: ProjectRole | null) {
    return this.call("set_grant", { user_id: userId, project_id: projectId, role });
  }
  invites() {
    return this.call<Invite[]>("invites");
  }
  createInvite(_workspaceId: string, role: Role, days: number) {
    return this.call<{ invite: Invite; link: string }>("create_invite", { role, days });
  }
  revokeInvite(_workspaceId: string, id: string) {
    return this.call("revoke_invite", { id });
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

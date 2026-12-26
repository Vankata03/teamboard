import { useEffect, useId, useState } from "react";
import { Device } from "../backend/types";
import { team, useModel } from "../model";
import { has, roleOf } from "../permissions";
import { newWorkspace, refreshAccess, renameWorkspace, signOut } from "../session";
import { syncNow } from "../teams";
import { NewPasswordField, PasswordField, useSubmit } from "../setup/fields";
import { ROLE_NAMES } from "./MembersDialog";
import { SettingRow } from "./SettingRow";
import { syncTitle } from "./SyncStatus";

// Settings › Account, for a team server's user, and Settings › Workspace.

/** One name to edit and save: Enter or the button saves, and a refusal shows under it. */
function NameForm({ label, name, autoComplete, save }: { label: string; name: string; autoComplete?: string; save(name: string): Promise<unknown> }) {
  const id = useId();
  const [typed, setTyped] = useState(name);
  const { busy, error, submit } = useSubmit(() => save(typed.trim()));
  return (
    <form onSubmit={submit}>
      <div className="field">
        <label htmlFor={id}>{label}</label>
        <span className="field-with-button">
          <input id={id} required value={typed} autoComplete={autoComplete ?? "off"} onChange={(event) => setTyped(event.target.value)} />
          <button className="button small" disabled={busy || !typed.trim() || typed.trim() === name}>
            Save
          </button>
        </span>
      </div>
      {error}
    </form>
  );
}

export function AccountPane() {
  const me = useModel((state) => state.me);
  const browser = useModel((state) => has(state, "browser"));
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [changed, setChanged] = useState(false);
  const change = useSubmit(async () => {
    setChanged(false);
    await team.changePassword(current, password);
    setCurrent("");
    setPassword("");
    setChanged(true);
  });
  const leave = useSubmit(signOut);
  if (!me) return null;
  return (
    <>
      <p className="settings-path">
        {me.user.email}, shown in History as {me.user.name} (<code>{me.user.handle}</code>).
      </p>
      <SettingRow id="accountName">
        <NameForm
          key={me.user.name}
          label="Name"
          name={me.user.name}
          autoComplete="name"
          save={async (name) => {
            await team.rename(name);
            await refreshAccess();
          }}
        />
      </SettingRow>
      <SettingRow id="accountPassword">
        <h4>Password</h4>
        <form className="password-form" onSubmit={change.submit}>
          {/* Tells a password manager whose password this is. */}
          <input type="text" autoComplete="username" value={me.user.email} readOnly hidden />
          <PasswordField label="Current password" autoComplete="current-password" value={current} onChange={setCurrent} />
          <NewPasswordField label="New password" value={password} onChange={setPassword} />
          <div className="preset-row">
            <button className="button" disabled={change.busy || !current || !password}>
              Change password
            </button>
          </div>
          {change.error}
          <p className="settings-path" role="status">
            {changed ? "Password changed. You were signed out everywhere else." : ""}
          </p>
        </form>
      </SettingRow>
      <Devices />
      {browser && (
        <SettingRow id="signOut">
          <h4>This browser</h4>
          <form className="preset-row" onSubmit={leave.submit}>
            <button className="button" disabled={leave.busy}>
              Sign out
            </button>
          </form>
          {leave.error}
        </SettingRow>
      )}
    </>
  );
}

/** The desktop apps the user is signed in on. One that is signed out keeps its copy and stops syncing. */
function Devices() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setDevices(await team.devices());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setAsking(null);
    setBusy(false);
  };
  useEffect(() => void attempt(async () => undefined), []);
  return (
    <SettingRow id="devices">
      <h4>Desktop apps</h4>
      {devices?.length === 0 && <p className="settings-path">You aren't signed in to this server in any desktop app.</p>}
      <ul className="manage-list" aria-label="Desktop apps">
        {devices?.map((device) => (
          <li key={device.id} className="manage-row">
            <span className="manage-name member-name">
              {device.name}
              {device.current && " (this computer)"}
              <small>Last used {new Date(device.last_used).toLocaleString()}</small>
            </span>
            {asking === device.id ? (
              <>
                <button className="button small destructive" autoFocus disabled={busy} onClick={() => attempt(() => team.endDevice(device.id))}>
                  Sign out now
                </button>
                <button className="button small" onClick={() => setAsking(null)}>
                  Keep
                </button>
              </>
            ) : (
              !device.current && (
                <button className="button small" aria-label={`Sign out ${device.name}`} onClick={() => setAsking(device.id)}>
                  Sign out…
                </button>
              )
            )}
          </li>
        ))}
      </ul>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
    </SettingRow>
  );
}

export function WorkspacePane() {
  const model = useModel();
  const { workspaces, may, present } = model;
  const workspace = workspaces?.workspaces.find((each) => each.id === workspaces.current);
  const role = roleOf(model);
  if (!workspace) return null;
  if (has(model, "local")) {
    return (
      <>
        <p className="settings-path">{workspace.name}. It is only on this computer.</p>
        <SettingRow id="shareWorkspace">
          <h4>Work on it together</h4>
          <div className="preset-row">
            <button className="button" onClick={() => present({ kind: "shareWorkspace" })}>
              Share this workspace…
            </button>
          </div>
        </SettingRow>
      </>
    );
  }
  if (!role) return null;
  return (
    <>
      <p className="settings-path">
        {workspace.name}. Your role is {ROLE_NAMES[role].toLowerCase()}.
      </p>
      {may("manageWorkspace") && (
        <SettingRow id="workspaceName">
          <NameForm key={workspace.name} label="Workspace name" name={workspace.name} save={renameWorkspace} />
        </SettingRow>
      )}
      <SettingRow id="members">
        <h4>Members</h4>
        <div className="preset-row">
          <button className="button" onClick={() => present({ kind: "members" })}>
            {may("manageWorkspace") ? "Members and invites…" : "Members…"}
          </button>
        </div>
      </SettingRow>
      {has(model, "browser") && may("createWorkspace") && (
        <SettingRow id="newWorkspace">
          <h4>More workspaces</h4>
          <div className="preset-row">
            <button className="button" onClick={newWorkspace}>
              New workspace…
            </button>
          </div>
        </SettingRow>
      )}
      {has(model, "replica") && (
        <>
          <SettingRow id="sync">
            <h4>Sync</h4>
            <p className="settings-path">
              {model.team ? syncTitle(model.team) : "Not synced yet"}, with <code>{workspace.server}</code>
            </p>
            <div className="preset-row">
              <button className="button" onClick={syncNow}>
                Sync now
              </button>
              <button className="button" onClick={() => present({ kind: "sync" })}>
                Details…
              </button>
              <button className="button" onClick={() => present({ kind: "refused" })}>
                Refused changes{model.team?.refused ? ` · ${model.team.refused}` : ""}…
              </button>
            </div>
          </SettingRow>
          <SettingRow id="leaveServer">
            <h4>Leave server</h4>
            <p className="settings-path">Stop syncing. You choose whether the copy on this computer stays.</p>
            <div className="preset-row">
              <button className="button" onClick={() => present({ kind: "leaveServer" })}>
                Leave server…
              </button>
            </div>
          </SettingRow>
        </>
      )}
    </>
  );
}

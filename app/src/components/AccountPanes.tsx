import { useId, useState } from "react";
import { server, useModel } from "../model";
import { roleOf } from "../permissions";
import { newWorkspace, refreshAccess, renameWorkspace, signOut } from "../session";
import { NewPasswordField, PasswordField, useSubmit } from "../setup/fields";
import { ROLE_NAMES } from "./MembersDialog";
import { SettingRow } from "./SettingRow";

// Settings › Account and Settings › Workspace, for a team server's user.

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
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [changed, setChanged] = useState(false);
  const change = useSubmit(async () => {
    setChanged(false);
    await server!.changePassword(current, password);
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
            await server!.rename(name);
            await refreshAccess(false);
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
      <SettingRow id="signOut">
        <h4>This browser</h4>
        <form className="preset-row" onSubmit={leave.submit}>
          <button className="button" disabled={leave.busy}>
            Sign out
          </button>
        </form>
        {leave.error}
      </SettingRow>
    </>
  );
}

export function WorkspacePane() {
  const model = useModel();
  const { workspaces, may, present } = model;
  const workspace = workspaces?.workspaces.find((each) => each.id === workspaces.current);
  const role = roleOf(model);
  if (!workspace || !role) return null;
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
      {may("createWorkspace") && (
        <SettingRow id="newWorkspace">
          <h4>More workspaces</h4>
          <div className="preset-row">
            <button className="button" onClick={newWorkspace}>
              New workspace…
            </button>
          </div>
        </SettingRow>
      )}
    </>
  );
}

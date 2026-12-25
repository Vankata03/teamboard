import { useState } from "react";
import { AppMark } from "../icons/AppMark";
import { useModel } from "../model";
import { DRAG_REGION } from "../window";

/**
 * First-run setup, and Add Workspace later (docs/adr/0004-workspaces-local-joined-or-hosted.md):
 * how to work. Only "Just me" exists yet; the team choices come with the team server (Phase 3).
 */
export function Setup({ onCancel }: { onCancel?(): void }) {
  const createLocal = useModel((state) => state.createLocalWorkspace);
  const error = useModel((state) => state.error);
  const [name, setName] = useState(onCancel ? "" : "Personal");
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    await createLocal(name);
    setBusy(false);
  };

  return (
    <div className="setup" {...DRAG_REGION}>
      <div className="setup-box">
        <AppMark />
        <h1>{onCancel ? "Add a workspace" : "Welcome to OpenBoard"}</h1>
        <p className="setup-lead">How do you want to work?</p>
        <div className="setup-choices">
          <section className="setup-choice current">
            <h2>Just me, on this computer</h2>
            <p>Everything stays in a file on this machine. No account, works offline.</p>
            <label className="field">
              <span>Workspace name</span>
              <input
                value={name}
                placeholder="Personal"
                autoFocus
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => event.key === "Enter" && !busy && create()}
              />
            </label>
            <button className="button prominent" disabled={busy} onClick={create}>
              Create workspace
            </button>
          </section>
          <section className="setup-choice unavailable" aria-disabled="true">
            <h2>Join a team server</h2>
            <p>Sign in to a server your team runs, with an address or an invite link.</p>
            <span className="soon">Comes with team servers</span>
          </section>
          <section className="setup-choice unavailable" aria-disabled="true">
            <h2>Host a team server here</h2>
            <p>This app becomes the server. Invite teammates with a link.</p>
            <span className="soon">Comes with team servers</span>
          </section>
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {onCancel && (
          <button className="button" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

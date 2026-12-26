import { useState } from "react";
import { AppMark } from "../icons/AppMark";
import { useModel } from "../model";
import { DRAG_REGION } from "../window";
import { HostServer } from "./HostServer";
import { ServerSteps } from "./ServerSteps";

/**
 * First-run setup, and Add Workspace later (docs/adr/0004-workspaces-local-joined-or-hosted.md):
 * how to work. An invite link the system opened goes straight to joining.
 */
export function Setup({ way: asked, cancellable }: { way?: "join" | "host"; cancellable?: boolean }) {
  const createLocal = useModel((state) => state.createWorkspace);
  const error = useModel((state) => state.error);
  const link = useModel((state) => state.teamLink);
  const present = useModel((state) => state.present);
  const [way, setWay] = useState(link ? "join" : (asked ?? null));
  const [name, setName] = useState(cancellable ? "" : "Personal");
  const [busy, setBusy] = useState(false);

  const create = async () => {
    setBusy(true);
    await createLocal(name);
    setBusy(false);
  };
  const back = () => (asked ? present(null) : setWay(null));

  if (way === "join") return <ServerSteps purpose="join" link={link ?? undefined} onBack={back} />;
  if (way === "host") return <HostServer onBack={back} />;
  return (
    <div className="setup" {...DRAG_REGION}>
      <div className="setup-box">
        <AppMark />
        <h1>{cancellable ? "Add a workspace" : "Welcome to OpenBoard"}</h1>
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
          <section className="setup-choice">
            <h2>Join a team server</h2>
            <p>Sign in to a server your team runs, with its address or an invite link. You can work offline, and your edits are sent when you're back.</p>
            <button className="button" onClick={() => setWay("join")}>
              Join a server…
            </button>
          </section>
          <section className="setup-choice">
            <h2>Host a team server here</h2>
            <p>This app becomes the server. Invite teammates on your network with a link.</p>
            <button className="button" onClick={() => setWay("host")}>
              Host a server…
            </button>
          </section>
        </div>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {cancellable && (
          <button className="button" onClick={() => present(null)}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

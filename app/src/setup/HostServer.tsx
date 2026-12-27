import { useEffect, useState } from "react";
import { HostStatus } from "../backend/types";
import { desktop, useModel } from "../model";
import { openWorkspace } from "../permissions";
import { IS_MAC } from "../platform";
import { EntranceBox } from "./Entrance";
import { accountOf, NOBODY, PersonFields, TextField, useSubmit } from "./fields";
import { ServerSteps, SharedFacts } from "./ServerSteps";

export const DEFAULT_PORT = 7443;
/** Ports a program may listen on without special rights. */
export const isPort = (text: string) => /^\d+$/.test(text) && Number(text) >= 1024 && Number(text) <= 65535;

const PROMPT = IS_MAC ? "macOS" : navigator.userAgent.includes("Windows") ? "Windows" : null;

/** What hosting on a desktop computer means, in plain words. */
export function HostFacts() {
  return (
    <ul className="facts">
      <li>
        <strong>Your computer is the server.</strong> Teammates sync only while it is on and OpenBoard is open. Meanwhile they keep working, and catch up later.
      </li>
      <li>
        <strong>It works on your local network.</strong> Teammates elsewhere need a VPN such as Tailscale. OpenBoard never changes your router.
      </li>
      <li>
        <strong>{PROMPT ? `${PROMPT} may ask about incoming connections.` : "A firewall may be in the way."}</strong>{" "}
        {PROMPT ? "Allow them on private networks, or nobody can reach the server." : "If you use one, let the server's port in, or nobody can reach the server."}
      </li>
    </ul>
  );
}

/** Starts the server in this app: with a new workspace, or with the open local one (`share`). */
export function HostServer({ share, onBack }: { share?: boolean; onBack(): void }) {
  const [host, setHost] = useState<HostStatus | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    desktop!.teams.hostStatus().then(setHost, (failure) => setFailure(failure.message));
  }, []);
  if (failure) {
    return (
      <EntranceBox title="Host a team server">
        <div className="error" role="alert">
          {failure}
        </div>
        <div className="entrance-buttons">
          <button className="button" autoFocus onClick={onBack}>
            Back
          </button>
        </div>
      </EntranceBox>
    );
  }
  if (!host) return <div className="window" />;
  if (!host.made) return <NewServer share={share} onBack={onBack} />;
  if (share && host.running) return <ServerSteps purpose="share" known={{ server: host.server, cert: host.cert, setup_needed: false, invite: null }} onBack={onBack} />;
  return <Hosting host={host} onHost={setHost} onBack={onBack} />;
}

/** This app has a server already: more workspaces come to it by sharing, and signing in opens one that is there. */
function Hosting({ host, onHost, onBack }: { host: HostStatus; onHost(host: HostStatus): void; onBack(): void }) {
  const { workspaces, present } = useModel();
  const [signIn, setSignIn] = useState(false);
  const { busy, error, submit } = useSubmit(async () => {
    const now = await desktop!.teams.hostSet({ running: true });
    if (!now.running) throw new Error(now.error ?? "The server didn't start.");
    onHost(now);
  });
  if (host.running && signIn) return <ServerSteps purpose="join" known={{ server: host.server, cert: host.cert, setup_needed: false, invite: null }} onBack={() => setSignIn(false)} />;
  return (
    <EntranceBox
      title={host.running ? "This app hosts a server already" : "Your server is off"}
      lead={host.running ? "Sign in to open a workspace that is on it. To put another one there, create one just for you, then share it from Settings › Workspace." : "Turn it on to open its workspaces or to share one there."}
    >
      <form className="setup-choice" onSubmit={host.running ? (event) => (event.preventDefault(), setSignIn(true)) : submit}>
        {error}
        <button className="button prominent" autoFocus disabled={busy}>
          {host.running ? "Sign in to your server…" : busy ? "Starting the server…" : "Turn it on"}
        </button>
      </form>
      <div className="entrance-buttons">
        {/* Settings opens over a workspace. */}
        {workspaces?.current && (
          <button className="button" onClick={() => present({ kind: "settings", pane: "hosting" })}>
            Hosting settings
          </button>
        )}
        <button className="button" onClick={onBack}>
          Back
        </button>
      </div>
    </EntranceBox>
  );
}

function NewServer({ share, onBack }: { share?: boolean; onBack(): void }) {
  const { enterWorkspace, present } = useModel.getState();
  const current = useModel((state) => openWorkspace(state)?.name ?? "");
  const [person, setPerson] = useState(NOBODY);
  const [workspace, setWorkspace] = useState(share ? current : "");
  const [port, setPort] = useState(String(DEFAULT_PORT));
  const { busy, error, submit } = useSubmit(async () => {
    if (!isPort(port)) throw new Error("The port is a number from 1024 to 65535.");
    await enterWorkspace(() => desktop!.teams.hostStart({ ...accountOf(person), workspace: workspace.trim(), port: Number(port), ...(share ? { share } : {}) }));
    present({ kind: "firstInvite" });
  });
  return (
    <EntranceBox title={share ? `Share ${current} from this computer` : "Host a team server"} lead="You own the server. The account is yours alone and lives on this computer.">
      <HostFacts />
      {share && <SharedFacts />}
      <form className="setup-choice" onSubmit={submit}>
        <PersonFields autoFocus person={person} onChange={setPerson} />
        <TextField label="Workspace name" placeholder="Your team's name" value={workspace} onChange={setWorkspace} />
        <details className="advanced">
          <summary>Advanced</summary>
          <TextField label="Port" value={port} hint="Change it only when another program uses it. It is part of every invite link." onChange={setPort} />
        </details>
        {error}
        <button className="button prominent" disabled={busy}>
          {busy ? "Starting the server…" : "Create account and start hosting"}
        </button>
      </form>
      {!busy && (
        <div className="entrance-buttons">
          <button className="button" onClick={onBack}>
            Back
          </button>
        </div>
      )}
    </EntranceBox>
  );
}

import { useEffect, useState } from "react";
import { HostStatus } from "../backend/types";
import { copyText } from "../clipboard";
import { desktop, useModel } from "../model";
import { openWorkspace } from "../permissions";
import { TextField, useSubmit } from "../setup/fields";
import { HostFacts, isPort } from "../setup/HostServer";
import { SettingRow } from "./SettingRow";

/** The server can stop by itself, when its port is taken for one. */
const LOOK_MS = 3000;

/** Settings › Hosting: the team server inside this app, whichever workspace is open. */
export function HostingPane() {
  const present = useModel((state) => state.present);
  const hosted = useModel((state) => openWorkspace(state)?.kind === "hosted");
  const [host, setHost] = useState<HostStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    const look = () => desktop!.teams.hostStatus().then(setHost, (failure) => setError(failure.message));
    void look();
    const timer = window.setInterval(look, LOOK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };
  const change = (what: Parameters<NonNullable<typeof desktop>["teams"]["hostSet"]>[0]) => attempt(async () => setHost(await desktop!.teams.hostSet(what)));

  const trouble = (error ?? host?.error) && (
    <div className="error" role="alert">
      {error ?? host?.error}
    </div>
  );
  if (!host) return trouble || null;
  if (!host.made) {
    return (
      <SettingRow id="hostRunning">
        <p className="settings-path">This app can be your team's server, with nothing else to install.</p>
        <HostFacts />
        <div className="preset-row">
          <button className="button" onClick={() => present({ kind: "addWorkspace", way: "host" })}>
            Host a team server…
          </button>
        </div>
        {trouble}
      </SettingRow>
    );
  }
  return (
    <>
      <SettingRow id="hostRunning">
        <label className="choice">
          <input type="checkbox" checked={host.running} disabled={busy} onChange={() => change({ running: !host.running })} />
          Run the team server while OpenBoard is open
        </label>
        <p className="settings-path" role="status">
          {host.running ? "It is running. Teammates sync while this computer is on and awake." : "It is off. Teammates keep working, and sync when it's back."}
        </p>
        {trouble}
      </SettingRow>
      <SettingRow id="hostKeepAwake">
        <label className="choice">
          <input type="checkbox" checked={host.keep_awake} disabled={busy} onChange={() => change({ keep_awake: !host.keep_awake })} />
          Keep this computer awake while the server runs
        </label>
      </SettingRow>
      <SettingRow id="hostAddresses">
        <h4>Addresses</h4>
        {host.addresses.length === 0 && <p className="settings-path">This computer isn't on a network now.</p>}
        <ul className="addresses" aria-label="Addresses">
          {host.addresses.map((address) => (
            <li key={address}>
              <code>{address}</code>
              <button
                className="button small"
                aria-label={`Copy ${address}`}
                onClick={() =>
                  attempt(async () => {
                    await copyText(address);
                    setCopied(address);
                  })
                }
              >
                {copied === address ? "Copied" : "Copy"}
              </button>
            </li>
          ))}
        </ul>
        <p className="settings-path">They work on your local network. An invite link holds one, and the certificate to expect, so teammates join with a link and not an address.</p>
      </SettingRow>
      <SettingRow id="hostInvite">
        <h4>Invite teammates</h4>
        <div className="preset-row">
          <button className="button" disabled={!hosted} onClick={() => present({ kind: "members" })}>
            Members and invites…
          </button>
          {!hosted && (
            <button className="button" onClick={() => present({ kind: "addWorkspace", way: "host" })}>
              Open a workspace on this server…
            </button>
          )}
        </div>
        {!hosted && <p className="settings-path">Open the workspace on this server first. If it isn't in the menu of workspaces, sign in to the server.</p>}
      </SettingRow>
      <SettingRow id="hostPort">
        <PortForm key={host.port} port={host.port} save={async (port) => setHost(await desktop!.teams.hostSet({ port }))} />
      </SettingRow>
    </>
  );
}

function PortForm({ port, save }: { port: number; save(port: number): Promise<void> }) {
  const [typed, setTyped] = useState(String(port));
  const { busy, error, submit } = useSubmit(async () => {
    if (!isPort(typed)) throw new Error("The port is a number from 1024 to 65535.");
    await save(Number(typed));
  });
  return (
    <form onSubmit={submit}>
      <TextField label="Port" value={typed} hint="Teammates who joined at the old port can't sync until you change it back or they join again." onChange={setTyped} />
      <div className="preset-row">
        <button className="button" disabled={busy || typed === String(port)}>
          Change port
        </button>
      </div>
      {error}
    </form>
  );
}

import { useEffect, useState } from "react";
import { CommandStatus } from "../backend/types";
import { commandLine, useModel } from "../model";
import { ACCENTS, Appearance, CommitDestination, ThemeTint } from "../settings";
import { Modal } from "./Dialogs";
import { IS_MAC } from "../platform";

const FILE_MANAGER = IS_MAC ? "Finder" : navigator.userAgent.includes("Windows") ? "File Explorer" : "the file manager";

const APPEARANCES: { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** The `openboard` command: on PATH or not, and the lines that connect an MCP client. */
function AgentsSection() {
  const [status, setStatus] = useState<CommandStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setBusy(false);
  };
  useEffect(() => {
    void attempt(async () => setStatus(await commandLine.status()));
  }, []);
  const install = (on: boolean) =>
    attempt(async () => {
      await commandLine.setInstalled(on);
      setStatus(await commandLine.status());
    });
  const copy = (name: string, text: string) =>
    attempt(async () => {
      await navigator.clipboard.writeText(text);
      setCopied(name);
    });

  return (
    <section className="settings-section">
      <h3>Agents</h3>
      {status?.executable && (
        <label className="choice">
          <input type="checkbox" checked={status.installed} disabled={busy || !status.can_change} onChange={() => install(!status.installed)} />
          Use the openboard command in terminals
        </label>
      )}
      {status && <p className="settings-path">{status.detail}</p>}
      {status?.mcp && (
        <>
          <p className="settings-path">
            Connect Claude Code to this workspace: <code>{status.mcp}</code>
          </p>
          <div className="preset-row">
            <button className="button" onClick={() => copy("mcp", status.mcp!)}>
              {copied === "mcp" ? "Copied" : "Copy MCP command"}
            </button>
            {status.mcp_wsl && (
              <button className="button" title="For Claude Code running inside WSL" onClick={() => copy("wsl", status.mcp_wsl!)}>
                {copied === "wsl" ? "Copied for WSL" : "Copy for WSL"}
              </button>
            )}
          </div>
        </>
      )}
      {error && (
        <p className="settings-path" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** App settings, kept on this computer, plus the open workspace's data file, export and import. */
export function SettingsDialog() {
  const { settings, setSettings, workspaces, exportData, importData, backupNow, lastBackup, showDataFile, showBackups, present } = useModel();
  const workspace = workspaces?.workspaces.find((w) => w.id === workspaces.current);
  return (
    <Modal title="Settings" wide>
      <section className="settings-section">
        <h3>Appearance</h3>
        <div className="segmented" role="radiogroup" aria-label="Appearance">
          {APPEARANCES.map((each) => (
            <button key={each.value} role="radio" aria-checked={settings.appearance === each.value} className={`tab${settings.appearance === each.value ? " current" : ""}`} onClick={() => setSettings({ ...settings, appearance: each.value })}>
              {each.label}
            </button>
          ))}
        </div>
        <div className="accent-row" role="radiogroup" aria-label="Accent color">
          {ACCENTS.map((accent) => (
            <button
              key={accent.token}
              role="radio"
              aria-checked={settings.accent === accent.token}
              aria-label={accent.token[0].toUpperCase() + accent.token.slice(1)}
              title={accent.token[0].toUpperCase() + accent.token.slice(1)}
              className={`accent-dot${settings.accent === accent.token ? " current" : ""}`}
              style={{ background: accent.light }}
              onClick={() => setSettings({ ...settings, accent: accent.token })}
            />
          ))}
        </div>
        <label className="field">
          <span>Project theme</span>
          <select value={settings.themeTint} onChange={(event) => setSettings({ ...settings, themeTint: event.target.value as ThemeTint })}>
            <option value="window">Sidebar and window</option>
            <option value="sidebar">Sidebar only</option>
            <option value="off">Off</option>
          </select>
        </label>
      </section>
      <section className="settings-section">
        <h3>Start</h3>
        <label className="field">
          <span>Open at launch</span>
          <select value={settings.openAt} onChange={(event) => setSettings({ ...settings, openAt: event.target.value as "home" | "last" })}>
            <option value="last">The last project</option>
            <option value="home">Home</option>
          </select>
        </label>
      </section>
      <section className="settings-section">
        <h3>Work items</h3>
        <label className="choice">
          <input type="checkbox" checked={settings.confirmDelete} onChange={() => setSettings({ ...settings, confirmDelete: !settings.confirmDelete })} />
          Ask before deleting a work item
        </label>
        <label className="field">
          <span>Open commits in</span>
          <select value={settings.commitDestination} onChange={(event) => setSettings({ ...settings, commitDestination: event.target.value as CommitDestination })}>
            <option value="openboard">OpenBoard</option>
            <option value="github">GitHub</option>
            {IS_MAC && <option value="gitnav">GitNav</option>}
          </select>
        </label>
      </section>
      <AgentsSection />
      <section className="settings-section">
        <h3>Connectors</h3>
        <p className="settings-path">Keep this workspace in step with other devices and services.</p>
        <div className="preset-row">
          <button className="button" onClick={() => present({ kind: "connectors" })}>
            Manage connectors…
          </button>
        </div>
      </section>
      <section className="settings-section">
        <h3>Data</h3>
        {workspace && (
          <p className="settings-path">
            {workspace.name}: <code>{workspace.path}</code>
          </p>
        )}
        <label className="choice">
          <input type="checkbox" checked={settings.automaticBackups} onChange={() => setSettings({ ...settings, automaticBackups: !settings.automaticBackups })} />
          Back up every day (the newest 14 are kept in Backups beside the data file)
        </label>
        {lastBackup && (
          <p className="settings-path">
            Last backup: <code>{lastBackup}</code>
          </p>
        )}
        <div className="preset-row">
          <button className="button" title={`Show the data file in ${FILE_MANAGER}`} onClick={showDataFile}>
            Show data file
          </button>
          <button className="button" title={`Open the Backups folder in ${FILE_MANAGER}`} onClick={showBackups}>
            Show backups
          </button>
          <button className="button" onClick={backupNow}>
            Back up now
          </button>
          <button className="button" onClick={() => exportData(null)}>
            Export all data…
          </button>
          <button className="button" onClick={importData}>
            Import…
          </button>
        </div>
      </section>
      <div className="dialog-buttons">
        <button className="button prominent" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

import { useEffect, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { CommandStatus } from "../backend/types";
import { desktop, useModel } from "../model";
import { ACCENTS, Appearance, CommitDestination, ThemeTint } from "../settings";
import { AccountPane, WorkspacePane } from "./AccountPanes";
import { HostingPane } from "./HostingPane";
import { AppIconPane } from "./AppIconPane";
import { SurfaceStyleRow } from "./SurfaceStyleRow";
import { lastPane, matchingSettings, panes, paneLabel, rememberPane, settingById, SettingEntry, SettingsPane } from "../settingsCatalog";
import { DisplayChoices } from "./BoardControls";
import { summary } from "./connectorText";
import { Modal } from "./Dialogs";
import { IS_MAC, isMod } from "../platform";
import { RevealedSetting, SettingRow } from "./SettingRow";
import { PageFrameSettings, SidebarSettings } from "./WindowSettings";

const FILE_MANAGER = IS_MAC ? "Finder" : navigator.userAgent.includes("Windows") ? "File Explorer" : "the file manager";

const APPEARANCES: { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** The `openboard` command: on PATH or not, and the lines that connect an MCP client. */
function AgentsPane() {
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
    void attempt(async () => setStatus(await desktop!.commandLine.status()));
  }, []);
  const install = (on: boolean) =>
    attempt(async () => {
      await desktop!.commandLine.setInstalled(on);
      setStatus(await desktop!.commandLine.status());
    });
  const copy = (name: string, text: string) =>
    attempt(async () => {
      await copyText(text);
      setCopied(name);
    });

  return (
    <>
      {status && (
        <SettingRow id="command">
          {status.executable && (
            <label className="choice">
              <input type="checkbox" checked={status.installed} disabled={busy || !status.can_change} onChange={() => install(!status.installed)} />
              Use the openboard command in terminals
            </label>
          )}
          <p className="settings-path">{status.detail}</p>
        </SettingRow>
      )}
      {status?.mcp && (
        <SettingRow id="mcp">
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
        </SettingRow>
      )}
      {error && (
        <p className="settings-path" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

function GeneralPane() {
  const { settings, setSettings } = useModel();
  return (
    <>
      <SettingRow id="openAt">
        <label className="field">
          <span>Open at launch</span>
          <select value={settings.openAt} onChange={(event) => setSettings({ ...settings, openAt: event.target.value as "home" | "last" })}>
            <option value="last">The last project</option>
            <option value="home">Home</option>
          </select>
        </label>
      </SettingRow>
      <SettingRow id="newTaskPosition">
        <label className="field">
          <span>Add new work items to the</span>
          <select value={settings.newTaskPosition} onChange={(event) => setSettings({ ...settings, newTaskPosition: event.target.value as "top" | "bottom" })}>
            <option value="top">Top of the lane</option>
            <option value="bottom">Bottom of the lane</option>
          </select>
        </label>
      </SettingRow>
      {desktop && (
        <SettingRow id="commitDestination">
          <label className="field">
            <span>Open commits in</span>
            <select value={settings.commitDestination} onChange={(event) => setSettings({ ...settings, commitDestination: event.target.value as CommitDestination })}>
              <option value="openboard">OpenBoard</option>
              <option value="github">GitHub</option>
              {IS_MAC && <option value="gitnav">GitNav</option>}
            </select>
          </label>
        </SettingRow>
      )}
      <SettingRow id="showCommitDate">
        <label className="choice">
          <input type="checkbox" checked={settings.showCommitDate} onChange={() => setSettings({ ...settings, showCommitDate: !settings.showCommitDate })} />
          Show commit dates
        </label>
      </SettingRow>
      <SettingRow id="confirmDelete">
        <label className="choice">
          <input type="checkbox" checked={settings.confirmDelete} onChange={() => setSettings({ ...settings, confirmDelete: !settings.confirmDelete })} />
          Ask before deleting a work item
        </label>
      </SettingRow>
      <SidebarSettings />
    </>
  );
}

function AppearancePane() {
  const { settings, setSettings } = useModel();
  return (
    <>
      <SettingRow id="appearance">
        <div className="field">
          <span>Theme</span>
          <div className="segmented" role="radiogroup" aria-label="Theme">
            {APPEARANCES.map((each) => (
              <button key={each.value} role="radio" aria-checked={settings.appearance === each.value} className={`tab${settings.appearance === each.value ? " current" : ""}`} onClick={() => setSettings({ ...settings, appearance: each.value })}>
                {each.label}
              </button>
            ))}
          </div>
        </div>
      </SettingRow>
      <SettingRow id="accent">
        <div className="field">
          <span>Accent color</span>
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
        </div>
      </SettingRow>
      <SettingRow id="themeTint">
        <label className="field">
          <span>Project theme</span>
          <select value={settings.themeTint} onChange={(event) => setSettings({ ...settings, themeTint: event.target.value as ThemeTint })}>
            <option value="window">Sidebar and window</option>
            <option value="sidebar">Sidebar only</option>
            <option value="off">Off</option>
          </select>
        </label>
      </SettingRow>
      <SurfaceStyleRow id="interfaceStyle" title="Interface style" hint="Glass buttons, menus and panels let the project's theme show through." />
      <PageFrameSettings />
    </>
  );
}

/** The data file and its backups, on this computer. */
function DataFileSettings() {
  const { settings, setSettings, workspaces, backupNow, lastBackup, showDataFile, showBackups } = useModel();
  const workspace = workspaces?.workspaces.find((w) => w.id === workspaces.current);
  return (
    <>
      <SettingRow id="dataFile">
        <h4>Data file</h4>
        {workspace && (
          <p className="settings-path">
            {workspace.name}: <code>{workspace.path}</code>
          </p>
        )}
        <div className="preset-row">
          <button className="button" title={`Show the data file in ${FILE_MANAGER}`} onClick={showDataFile}>
            Show data file
          </button>
        </div>
      </SettingRow>
      <SettingRow id="automaticBackups">
        <label className="choice">
          <input type="checkbox" checked={settings.automaticBackups} onChange={() => setSettings({ ...settings, automaticBackups: !settings.automaticBackups })} />
          Back up every day (the newest 14 are kept in Backups beside the data file)
        </label>
      </SettingRow>
      <SettingRow id="backups">
        <h4>Backups</h4>
        {lastBackup && (
          <p className="settings-path">
            Last backup: <code>{lastBackup}</code>
          </p>
        )}
        <div className="preset-row">
          <button className="button" onClick={backupNow}>
            Back up now
          </button>
          <button className="button" title={`Open the Backups folder in ${FILE_MANAGER}`} onClick={showBackups}>
            Show backups
          </button>
        </div>
      </SettingRow>
    </>
  );
}

/** The open workspace's data file, backups, export and import. */
function DataPane() {
  const { exportData, importData, may } = useModel();
  return (
    <>
      {desktop && <DataFileSettings />}
      {may("transferAll") && (
        <SettingRow id="transfer">
          <h4>Import and export</h4>
          <div className="preset-row">
            <button className="button" onClick={() => exportData(null)}>
              Export all data…
            </button>
            <button className="button" onClick={importData}>
              Import…
            </button>
          </div>
        </SettingRow>
      )}
    </>
  );
}

/** The installed connectors; each opens in the Connectors dialog, where they are set up. */
function ConnectorsPane() {
  const { connectors, present } = useModel();
  return (
    <>
      <p className="settings-path">Keep this workspace in step with other devices and services.</p>
      {connectors.map((connector) => (
        <button key={connector.id} className="settings-connector" onClick={() => present({ kind: "connectors", id: connector.id })}>
          <span>{connector.name}</span>
          <small>{summary(connector)}</small>
        </button>
      ))}
      <div className="preset-row">
        <button className="button" onClick={() => present({ kind: "connectors" })}>
          Manage connectors…
        </button>
      </div>
    </>
  );
}

/**
 * App settings, kept on this computer, the open workspace's data, and with a team server the account: panes on the left
 * under a search field (Ctrl+F, ⌘F), the chosen pane on the right. Typing lists the matching settings by
 * pane; picking one, or Enter for the first, opens its pane and points out its row. Ctrl+K hands
 * over a setting (`reveal`) or a pane the same way. Escape clears a search first, then closes.
 */
export function SettingsDialog({ pane: asked, reveal }: { pane?: SettingsPane; reveal?: string }) {
  const model = useModel();
  const { present } = model;
  const available = panes(model);
  const [chosen, setPane] = useState<SettingsPane>(() => (reveal && settingById(reveal)?.pane) || asked || lastPane(model));
  // A pane can go while it shows, when the user's role changes.
  const pane = available.some((each) => each.pane === chosen) ? chosen : "general";
  const [query, setQuery] = useState("");
  const [revealed, setRevealed] = useState(reveal ? { id: reveal, at: 0 } : null);
  const search = useRef<HTMLInputElement>(null);
  const results = matchingSettings(query, model);

  useEffect(() => rememberPane(pane), [pane]);
  useEffect(() => {
    if (!revealed) return;
    const timer = window.setTimeout(() => setRevealed(null), 2000);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  const show = (next: SettingsPane) => {
    setPane(next);
    setRevealed(null);
  };
  const pick = (entry: SettingEntry) => {
    if (entry.connector) return present({ kind: "connectors", id: entry.connector });
    setPane(entry.pane);
    setRevealed((last) => ({ id: entry.id, at: (last?.at ?? 0) + 1 }));
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && query) {
      event.stopPropagation();
      setQuery("");
      search.current?.focus();
    } else if (isMod(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      search.current?.select();
    }
  };

  return (
    <Modal title="Settings" className="settings-dialog">
      {/* Takes the focus of a click beside a control, so the keys above keep working. */}
      <div className="settings-body" tabIndex={-1} onKeyDown={onKeyDown}>
        <nav className="settings-panes" aria-label="Settings panes">
          <input
            ref={search}
            type="search"
            className="settings-search"
            placeholder="Search"
            aria-label="Search settings"
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => event.key === "Enter" && results[0] && pick(results[0])}
          />
          <div className="settings-pane-list">
            {!query.trim()
              ? available.map((each) => (
                  <button key={each.pane} className={`sidebar-row${pane === each.pane ? " current" : ""}`} aria-current={pane === each.pane ? "page" : undefined} onClick={() => show(each.pane)}>
                    {each.label}
                  </button>
                ))
              : available.filter((each) => results.some((entry) => entry.pane === each.pane)).map((each) => (
                  <section key={each.pane} aria-label={each.label}>
                    <div className="palette-group">{each.label}</div>
                    {results
                      .filter((entry) => entry.pane === each.pane)
                      .map((entry) => (
                        <button key={entry.id} className={`sidebar-row settings-result${revealed?.id === entry.id ? " current" : ""}`} onClick={() => pick(entry)}>
                          {entry.title}
                          {entry.section && <small>{entry.section}</small>}
                        </button>
                      ))}
                  </section>
                ))}
            {query.trim() && results.length === 0 && <div className="empty">No settings match “{query}”.</div>}
          </div>
        </nav>
        <section className="settings-pane" aria-label={paneLabel(pane)}>
          <h3>{paneLabel(pane)}</h3>
          <RevealedSetting.Provider value={revealed}>
            {pane === "account" && <AccountPane />}
            {pane === "workspace" && <WorkspacePane />}
            {pane === "hosting" && <HostingPane />}
            {pane === "general" && <GeneralPane />}
            {pane === "appearance" && <AppearancePane />}
            {pane === "icon" && <AppIconPane />}
            {pane === "board" && (
              <>
                <SurfaceStyleRow id="cardStyle" title="Cards" hint="Glass cards let the project's theme show through the board." />
                <DisplayChoices swimlanes />
              </>
            )}
            {pane === "data" && <DataPane />}
            {pane === "connectors" && <ConnectorsPane />}
            {pane === "agents" && <AgentsPane />}
          </RevealedSetting.Provider>
        </section>
      </div>
      <div className="dialog-buttons">
        <button className="button prominent" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

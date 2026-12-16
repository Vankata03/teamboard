import { useModel } from "../model";
import { ACCENTS, Appearance, ThemeTint } from "../settings";
import { Modal } from "./Dialogs";
import { IS_MAC } from "../platform";

const FILE_MANAGER = IS_MAC ? "Finder" : navigator.userAgent.includes("Windows") ? "File Explorer" : "the file manager";

const APPEARANCES: { value: Appearance; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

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

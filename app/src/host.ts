import { AppIcons, Backend, CommandLine, Connectors, DataFiles, Machine, Shell, TeamAccount, Teams, TeamServer, Workspaces } from "./backend/backend";
import { BrowserDataFiles, BrowserShell, HttpBackend, HttpServer, HttpWorkspaces } from "./backend/http";
import { TauriAppIcons, TauriBackend, TauriCommandLine, TauriConnectors, TauriDataFiles, TauriMachine, TauriShell, TauriTeams, TauriWorkspaces } from "./backend/tauri";

// Where the app runs. The same build starts in the desktop app and in a browser, and this is the only
// place that asks which: everything else asks for the part it needs (`desktop`, `server`) and leaves
// its controls out when there is none.

/** What only the desktop app has. */
export interface Desktop {
  machine: Machine;
  connectors: Connectors;
  commandLine: CommandLine;
  appIcons: AppIcons;
  teams: Teams;
}

export interface Host {
  backend: Backend;
  workspaces: Workspaces;
  dataFiles: DataFiles;
  shell: Shell;
  desktop: Desktop | null;
  /** The team server a browser's page came from. */
  server: TeamServer | null;
  /**
   * The account and the members of the open workspace, wherever its server is. A local workspace has
   * neither: what uses this asks for `server` first (`has` in `permissions.ts`).
   */
  team: TeamAccount;
}

const inShell = "__TAURI_INTERNALS__" in window;

const teams = new TauriTeams();
const server = new HttpServer();

export const host: Host = inShell
  ? {
      backend: new TauriBackend(),
      workspaces: new TauriWorkspaces(),
      dataFiles: new TauriDataFiles(),
      shell: new TauriShell(),
      desktop: { machine: new TauriMachine(), connectors: new TauriConnectors(), commandLine: new TauriCommandLine(), appIcons: new TauriAppIcons(), teams },
      server: null,
      team: teams,
    }
  : {
      backend: new HttpBackend(),
      workspaces: new HttpWorkspaces(),
      dataFiles: new BrowserDataFiles(),
      shell: new BrowserShell(),
      desktop: null,
      server,
      team: server,
    };

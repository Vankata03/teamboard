import { CARD_FIELDS } from "./display";
import { APP_ICON_STYLES } from "./icons/appIcons";
import type { State } from "./model";
import { has, Part, Permission } from "./permissions";
import { IS_MAC } from "./platform";
import { ACCENTS } from "./settings";

// Every control in Settings as search sees it, as the Mac app's SettingsCatalog. The search field in
// Settings and Ctrl+K (⌘K) list the matches; picking one opens its pane and points out its row
// (`SettingRow` with the same id). A new setting gets an entry here. A pane or setting that `needs` a
// part of the app, or that the user must be allowed to change (`may`), is only found where it shows.

export type SettingsPane = "general" | "appearance" | "icon" | "board" | "data" | "connectors" | "agents" | "account" | "workspace" | "hosting";

interface Limits {
  needs?: Part;
  may?: Permission;
}

const PANES: ({ pane: SettingsPane; label: string } & Limits)[] = [
  { pane: "account", label: "Account", needs: "server" },
  { pane: "workspace", label: "Workspace" },
  { pane: "hosting", label: "Hosting", needs: "adding" },
  { pane: "general", label: "General" },
  { pane: "appearance", label: "Appearance" },
  { pane: "icon", label: "Icon", needs: "desktop" },
  { pane: "board", label: "Board" },
  { pane: "data", label: "Data" },
  { pane: "connectors", label: "Connectors", needs: "desktop" },
  { pane: "agents", label: "Agents", needs: "desktop" },
];

const allowed = ({ needs, may }: Limits, state: State) => (!needs || has(state, needs)) && (!may || state.may(may));

/** The panes Settings has here, for this user: those with something in them. */
export const panes = (state: State) => PANES.filter((each) => allowed(each, state) && (each.pane === "connectors" || SETTINGS.some((entry) => entry.pane === each.pane && allowed(entry, state))));

export const paneLabel = (pane: SettingsPane) => PANES.find((each) => each.pane === pane)!.label;

export interface SettingEntry extends Limits {
  id: string;
  pane: SettingsPane;
  title: string;
  /** What the control belongs to inside its pane: a group of controls, or a connector. */
  section?: string;
  /** Words people search for that the title lacks: synonyms and the control's options. */
  keywords: string;
  /** A connector's own setting: it opens in the Connectors dialog. */
  connector?: string;
}

const SETTINGS: SettingEntry[] = [
  { id: "accountName", pane: "account", title: "Name", keywords: "display user profile email" },
  { id: "accountPassword", pane: "account", title: "Password", keywords: "change security sign in login" },
  { id: "devices", pane: "account", title: "Desktop apps", keywords: "devices computers signed in sessions sign out" },
  { id: "signOut", pane: "account", title: "Sign out", keywords: "log out leave session", needs: "browser" },
  { id: "workspaceName", pane: "workspace", title: "Workspace name", keywords: "rename team", needs: "server", may: "manageWorkspace" },
  { id: "members", pane: "workspace", title: "Members", keywords: "invite people team roles access viewer admin", needs: "server" },
  { id: "newWorkspace", pane: "workspace", title: "New workspace", keywords: "create add team", needs: "browser", may: "createWorkspace" },
  { id: "shareWorkspace", pane: "workspace", title: "Share this workspace", keywords: "team server upload invite people together collaborate", needs: "local" },
  { id: "sync", pane: "workspace", title: "Sync", keywords: "server status offline now refused changes edits", needs: "replica" },
  { id: "leaveServer", pane: "workspace", title: "Leave server", keywords: "stop sync disconnect remove copy team", needs: "replica" },
  { id: "hostRunning", pane: "hosting", title: "Run the team server", keywords: "host on off start stop firewall" },
  { id: "hostKeepAwake", pane: "hosting", title: "Keep this computer awake", keywords: "sleep power server host" },
  { id: "hostAddresses", pane: "hosting", title: "Addresses", keywords: "ip url network server host lan" },
  { id: "hostInvite", pane: "hosting", title: "Invite teammates", keywords: "link members people server host" },
  { id: "hostPort", pane: "hosting", title: "Port", keywords: "server host network 7443" },
  { id: "openAt", pane: "general", title: "Open at launch", keywords: "start startup home last project" },
  { id: "newTaskPosition", pane: "general", title: "Add new work items to the", keywords: "task position order top bottom lane" },
  { id: "commitDestination", pane: "general", title: "Open commits in", needs: "desktop", keywords: `git repository openboard github viewer${IS_MAC ? " gitnav" : ""}` },
  { id: "showCommitDate", pane: "general", title: "Show commit dates", keywords: "git committed time hide work item" },
  { id: "confirmDelete", pane: "general", title: "Ask before deleting a work item", keywords: "confirm delete warning alert task" },
  { id: "sidebarPeeks", pane: "general", title: "Show the hidden sidebar when pointing at the left edge", section: "Sidebar", keywords: "peek hover auto hide reveal mouse" },
  { id: "swipeProjects", pane: "general", title: "Switch projects with a sideways swipe or the mouse's back and forward buttons", section: "Sidebar", keywords: "trackpad touchpad gesture two finger wheel space mouse button" },
  { id: "appearance", pane: "appearance", title: "Theme", keywords: "appearance mode dark light night system" },
  { id: "accent", pane: "appearance", title: "Accent color", keywords: `colour tint highlight ${ACCENTS.map((each) => each.token).join(" ")}` },
  { id: "themeTint", pane: "appearance", title: "Project theme", keywords: "color colour tint gradient sidebar window off" },
  { id: "interfaceStyle", pane: "appearance", title: "Interface style", keywords: "buttons menus dialogs panels glass solid transparent translucent transparency blur" },
  { id: "appIconLook", pane: "icon", title: "Look", section: "App icon", keywords: "dock taskbar light dark white black" },
  { id: "appIcon", pane: "icon", title: "App icon", keywords: `logo dock taskbar window style ${APP_ICON_STYLES.map((each) => each.title).join(" ")}` },
  { id: "cardStyle", pane: "board", title: "Cards", keywords: "card style glass solid transparent translucent transparency" },
  { id: "pageFrame", pane: "appearance", title: "Frame around the page", section: "Page frame", keywords: "border inset window show hide" },
  { id: "pageFrameWidth", pane: "appearance", title: "Frame width", section: "Page frame", keywords: "border margin inset size" },
  { id: "pageCorners", pane: "appearance", title: "Page corners", section: "Page frame", keywords: "corner radius rounded round" },
  { id: "pageFrameInFullScreen", pane: "appearance", title: "In full screen", needs: "desktop", section: "Page frame", keywords: "fullscreen keep hide frame" },
  { id: "swimlanes", pane: "board", title: "Swimlanes", keywords: "group row kanban none module priority label" },
  ...CARD_FIELDS.map(({ field, label }): SettingEntry => ({ id: `field-${field}`, pane: "board", title: label, section: "Card fields", keywords: `show${field === "due" ? " deadline" : field === "labels" ? " tags" : ""}` })),
  { id: "backlog", pane: "board", title: "Show the backlog on the board", keywords: "lane column hide" },
  { id: "density", pane: "board", title: "Density", keywords: "card spacing size comfortable compact" },
  { id: "doneWindow", pane: "board", title: "Done lanes show", keywords: "finished completed hide old last 7 30 days all" },
  { id: "dataFile", pane: "data", title: "Data file", needs: "desktop", keywords: "location path folder sqlite database storage show finder explorer" },
  { id: "automaticBackups", pane: "data", title: "Back up every day", needs: "desktop", keywords: "automatic backup daily" },
  { id: "backups", pane: "data", title: "Backups", needs: "desktop", keywords: "back up now last backup show restore" },
  { id: "transfer", pane: "data", title: "Import and export", may: "transferAll", keywords: "json move copy another computer migrate" },
  { id: "command", pane: "agents", title: "Use the openboard command in terminals", keywords: "path cli shell install" },
  { id: "mcp", pane: "agents", title: "Connect Claude Code", keywords: "mcp server agent copy command wsl" },
];

/** The words of a text, in lower case and without accents. */
export const words = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * The settings that match `query`, installed connectors' own included: every word must start a word
 * of the title, section or keywords. Matches in the title come first.
 */
export function matchingSettings(query: string, state: State): SettingEntry[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  const all = [
    ...SETTINGS.filter((entry) => allowed(entry, state) && allowed(PANES.find((each) => each.pane === entry.pane)!, state)),
    ...state.connectors.flatMap((connector) =>
      connector.settings.map((field): SettingEntry => ({ id: `connector-${connector.id}-${field.key}`, pane: "connectors", title: field.label, section: connector.name, keywords: "connector", connector: connector.id })),
    ),
  ];
  const matches = (text: string) => {
    const has = words(text);
    return wanted.every((word) => has.some((each) => each.startsWith(word)));
  };
  const found = all.filter((entry) => matches(`${entry.title} ${entry.section ?? ""} ${entry.keywords}`));
  return [...found.filter((entry) => matches(entry.title)), ...found.filter((entry) => !matches(entry.title))];
}

/** Where the control lives, as a search result shows it: "Board › Card fields". */
export const settingLocation = (entry: SettingEntry) => [paneLabel(entry.pane), entry.section].filter(Boolean).join(" › ");

const KEY = "openboard.settingsPane";

/** The pane shown last, kept between launches. */
export function lastPane(state: State): SettingsPane {
  try {
    const saved = localStorage.getItem(KEY);
    return panes(state).find((each) => each.pane === saved)?.pane ?? "general";
  } catch {
    return "general";
  }
}

export function rememberPane(pane: SettingsPane) {
  try {
    localStorage.setItem(KEY, pane);
  } catch {
    // A pane that isn't kept is no reason to fail.
  }
}

/** The pane and row of a setting's id. */
export const settingById = (id: string) => SETTINGS.find((entry) => entry.id === id);

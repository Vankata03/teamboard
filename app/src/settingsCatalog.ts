import { ConnectorInfo } from "./backend/types";
import { CARD_FIELDS } from "./display";
import { APP_ICON_STYLES } from "./icons/appIcons";
import { IS_MAC } from "./platform";
import { ACCENTS } from "./settings";

// Every control in Settings as search sees it, as the Mac app's SettingsCatalog. The search field in
// Settings and Ctrl+K (⌘K) list the matches; picking one opens its pane and points out its row
// (`SettingRow` with the same id). A new setting gets an entry here.

export type SettingsPane = "general" | "appearance" | "icon" | "board" | "data" | "connectors" | "agents";

export const PANES: { pane: SettingsPane; label: string }[] = [
  { pane: "general", label: "General" },
  { pane: "appearance", label: "Appearance" },
  { pane: "icon", label: "Icon" },
  { pane: "board", label: "Board" },
  { pane: "data", label: "Data" },
  { pane: "connectors", label: "Connectors" },
  { pane: "agents", label: "Agents" },
];

export const paneLabel = (pane: SettingsPane) => PANES.find((each) => each.pane === pane)!.label;

export interface SettingEntry {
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
  { id: "openAt", pane: "general", title: "Open at launch", keywords: "start startup home last project" },
  { id: "newTaskPosition", pane: "general", title: "Add new work items to the", keywords: "task position order top bottom lane" },
  { id: "commitDestination", pane: "general", title: "Open commits in", keywords: `git repository openboard github viewer${IS_MAC ? " gitnav" : ""}` },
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
  { id: "pageFrameInFullScreen", pane: "appearance", title: "In full screen", section: "Page frame", keywords: "fullscreen keep hide frame" },
  { id: "swimlanes", pane: "board", title: "Swimlanes", keywords: "group row kanban none module priority label" },
  ...CARD_FIELDS.map(({ field, label }): SettingEntry => ({ id: `field-${field}`, pane: "board", title: label, section: "Card fields", keywords: `show${field === "due" ? " deadline" : field === "labels" ? " tags" : ""}` })),
  { id: "backlog", pane: "board", title: "Show the backlog on the board", keywords: "lane column hide" },
  { id: "density", pane: "board", title: "Density", keywords: "card spacing size comfortable compact" },
  { id: "doneWindow", pane: "board", title: "Done lanes show", keywords: "finished completed hide old last 7 30 days all" },
  { id: "dataFile", pane: "data", title: "Data file", keywords: "location path folder sqlite database storage show finder explorer" },
  { id: "automaticBackups", pane: "data", title: "Back up every day", keywords: "automatic backup daily" },
  { id: "backups", pane: "data", title: "Backups", keywords: "back up now last backup show restore" },
  { id: "transfer", pane: "data", title: "Import and export", keywords: "json move copy another computer migrate" },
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
export function matchingSettings(query: string, connectors: ConnectorInfo[]): SettingEntry[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  const all = [
    ...SETTINGS,
    ...connectors.flatMap((connector) =>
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
export function lastPane(): SettingsPane {
  try {
    const saved = localStorage.getItem(KEY);
    return PANES.find((each) => each.pane === saved)?.pane ?? "general";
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

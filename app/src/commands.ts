import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { copyText } from "./clipboard";
import { desktop, readyToRun, server, State, TABS, useModel } from "./model";
import { has, Part, Permission } from "./permissions";
import { IS_MAC } from "./platform";
import { Swimlanes } from "./display";
import { ADD_LINK } from "./components/Links";
import { newWorkspace, signOut } from "./session";
import { syncNow } from "./teams";
import { setFullScreen } from "./window";

// The app's commands in one table, as the Windows app's Commands.cs: the menu bar and the window's
// keyboard shortcuts both come from it, and both run the same model actions the buttons use.
//
// The shell draws the native menu from `menuSpec` (sent whenever it changes) and reports a click as
// a `menu` event with the command's id. Keys are handled here, in the web view, on every platform:
// on Windows the menu only shows them (after a tab, as Windows menus do), so a key can't fire both
// as an accelerator and as a keydown; on macOS the menu has real key equivalents, which WebKit
// offers the page first, and `run` also ignores a second run of one command from the other source.
//
// In a browser there is no menu bar: every command has a control on the page, and the keys the
// browser keeps for itself (`TAKEN`) are neither handled nor shown.

/**
 * A key: `code` is a `KeyboardEvent.code`. `mod` is ⌘ on macOS and Ctrl elsewhere; `control` is ⌃ on
 * macOS and Alt elsewhere (the Windows app maps ⌃⌘ and ⌥⌘ both to Ctrl+Alt, ⌃1 to Alt+1).
 */
export interface Key {
  code: string;
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
  control?: boolean;
  /** Shown in the menu but left to the page: a plain key a text field needs (Delete). */
  showOnly?: boolean;
  /** Not on Windows and Linux, where the combination is taken (⌃⌥1 would be Alt+1). */
  macOnly?: boolean;
  /** In a browser only, for a command whose own key the browser takes. */
  browserOnly?: boolean;
  /** Left to the text field that has the focus. */
  notTyping?: boolean;
}

export interface Command {
  id: string;
  label: string | ((state: State) => string);
  /** How the Keyboard Shortcuts table says it, when the menu's label alone is unclear there. */
  help?: string;
  keys?: Key[];
  /** The part of the app it works on: without it the command does nothing, or isn't there at all. */
  needs?: Part;
  /** What the user must be allowed to do. */
  may?: Permission;
  enabled(state: State): boolean;
  checked?(state: State): boolean;
  /** False: the key does nothing while a text field has focus (the menu item still works). */
  whileTyping?: boolean;
  run(state: State): unknown;
}

type Entry = string | null | { submenu: string; items: Entry[]; enabled?: (state: State) => boolean } | { native: string };

const ready = (s: State) => Boolean(s.workspaces?.current);
const inProject = (s: State) => ready(s) && !s.home && Boolean(s.projects.find((p) => p.id === s.projectId));
const selected = (s: State) => (s.home ? undefined : s.tasks.find((task) => task.id === s.selectedId));
/** A selected work item, with nothing open over the window. */
const free = (s: State) => !s.presentation && Boolean(selected(s));
const project = (s: State) => s.projects.find((p) => p.id === s.projectId)!;
const laneIndex = (s: State) => s.lanes.findIndex((lane) => lane.id === selected(s)?.lane_id);
const pinned = (s: State) => s.pins.some((pin) => pin.kind === "task" && pin.item_id === s.selectedId);
const held = (s: State) => ["working", "blocked"].includes(selected(s)?.agent_session ?? "");

const SWIMLANES: { by: Swimlanes; label: string }[] = [
  { by: "none", label: "None" },
  { by: "module", label: "Module" },
  { by: "priority", label: "Priority" },
  { by: "label", label: "Label" },
];

const ALL: Command[] = [
  // File
  { id: "new-task", may: "edit", label: "New Work Item…", keys: [{ mod: true, code: "KeyN" }, { control: true, code: "KeyN", browserOnly: true, notTyping: true }], enabled: inProject, run: (s) => s.createTask() },
  { id: "new-project", may: "arrangeProjects", label: "New Project…", keys: [{ mod: true, shift: true, code: "KeyN" }, { control: true, shift: true, code: "KeyN", browserOnly: true, notTyping: true }], enabled: ready, run: (s) => s.newProject() },
  { id: "import", may: "transferAll", label: "Import…", keys: [{ mod: true, shift: true, code: "KeyI" }], enabled: ready, run: (s) => s.importData() },
  { id: "export", may: "transferAll", label: "Export…", keys: [{ mod: true, shift: true, code: "KeyE" }], enabled: ready, run: (s) => s.exportData(null) },
  { id: "back-up", needs: "desktop", label: "Back Up Now", keys: [{ mod: true, shift: true, code: "KeyB" }], enabled: ready, run: (s) => s.backupNow() },
  { id: "show-backups", needs: "desktop", label: "Show Backups", keys: [{ mod: true, alt: true, code: "KeyB" }], enabled: ready, run: (s) => s.showBackups() },
  { id: "connectors", needs: "desktop", label: "Connectors…", keys: [{ mod: true, shift: true, code: "KeyK" }], enabled: ready, run: (s) => s.present({ kind: "connectors" }) },
  {
    id: "run-connectors", needs: "desktop",
    label: "Run All Connectors",
    // ⌥⌘R as in the Mac app; Ctrl+Alt+R renames the project on Windows and Linux, so Shift is added there.
    keys: [IS_MAC ? { mod: true, alt: true, code: "KeyR" } : { mod: true, alt: true, shift: true, code: "KeyR" }],
    enabled: (s) => ready(s) && s.connectorsRun && s.connectors.some(readyToRun),
    run: (s) => s.runAllConnectors(),
  },
  { id: "settings", label: IS_MAC ? "Settings…" : "Settings", keys: [{ mod: true, code: "Comma" }], enabled: () => true, run: (s) => s.present({ kind: "settings" }) },
  // View
  {
    id: "search",
    label: "Search…",
    help: "Search and commands",
    keys: [{ mod: true, code: "KeyK" }],
    enabled: ready,
    run: (s) => s.present(s.presentation?.kind === "search" ? null : { kind: "search" }),
  },
  { id: "home", label: "Home", keys: [{ mod: true, code: "Digit0" }], enabled: ready, checked: (s) => ready(s) && s.home, run: (s) => s.goHome() },
  ...TABS.map(
    (tab, index): Command => ({
      id: `tab-${tab.view}`,
      label: tab.label,
      keys: [{ mod: true, code: `Digit${index + 1}` }],
      enabled: inProject,
      checked: (s) => inProject(s) && s.view === tab.view,
      run: (s) => s.setView(tab.view),
    }),
  ),
  {
    id: "next-project",
    label: "Next Project",
    keys: [{ mod: true, alt: true, code: "ArrowRight" }],
    enabled: (s) => ready(s) && s.projects.length > 0,
    run: (s) => s.stepProject(1),
  },
  {
    id: "previous-project",
    label: "Previous Project",
    keys: [{ mod: true, alt: true, code: "ArrowLeft" }],
    enabled: (s) => ready(s) && s.projects.length > 0,
    run: (s) => s.stepProject(-1),
  },
  {
    id: "all-projects",
    label: "All Projects…",
    help: "List all projects",
    keys: [{ mod: true, code: "KeyP" }],
    enabled: (s) => ready(s) && s.projects.length > 0,
    run: (s) => s.toggleProjectList(),
  },
  ...Array.from(
    { length: 9 },
    (_, index): Command => ({
      id: `go-project-${index + 1}`,
      label: (s) => s.projects[index]?.name ?? "",
      keys: [{ control: true, code: `Digit${index + 1}` }],
      enabled: (s) => ready(s) && Boolean(s.projects[index]),
      checked: (s) => inProject(s) && s.projects[index]?.id === s.projectId,
      run: (s) => s.openProject(s.projects[index].id),
    }),
  ),
  ...SWIMLANES.map(
    ({ by, label }, index): Command => ({
      id: `swimlanes-${by}`,
      label,
      keys: [{ control: true, alt: true, code: `Digit${index + 1}`, macOnly: true }],
      enabled: inProject,
      checked: (s) => s.display.swimlanes === by,
      run: (s) => s.setDisplay({ ...s.display, swimlanes: by }),
    }),
  ),
  {
    id: "commit-date",
    label: (s) => (s.settings.showCommitDate ? "Hide Commit Date" : "Show Commit Date"),
    help: "Hide or show commit dates",
    keys: [{ mod: true, alt: true, code: "KeyD" }],
    enabled: ready,
    run: (s) => s.setSettings({ ...s.settings, showCommitDate: !s.settings.showCommitDate }),
  },
  {
    id: "page-frame",
    label: (s) => (s.settings.pageFrame ? "Hide Page Frame" : "Show Page Frame"),
    help: "Hide or show the frame around the page",
    keys: [{ mod: true, alt: true, code: "KeyF" }],
    enabled: ready,
    run: (s) => s.setSettings({ ...s.settings, pageFrame: !s.settings.pageFrame }),
  },
  {
    id: "sidebar",
    label: (s) => (s.sidebarHidden ? "Show Sidebar" : "Hide Sidebar"),
    help: "Hide or show the sidebar",
    keys: [{ mod: true, code: "KeyS" }],
    enabled: () => true,
    run: (s) => s.toggleSidebar(),
  },
  // Project
  { id: "project-settings", may: "edit", label: "Project Settings…", keys: [{ mod: true, alt: true, code: "Comma" }], enabled: inProject, run: (s) => s.present({ kind: "projectSettings" }) },
  {
    id: "edit-theme", may: "edit",
    label: "Edit Theme…",
    help: "Edit the project's theme",
    keys: [{ mod: true, shift: true, code: "KeyT" }],
    enabled: inProject,
    run: (s) => s.present(s.presentation?.kind === "themeEditor" ? null : { kind: "themeEditor" }),
  },
  { id: "rename-project", may: "edit", label: "Rename…", help: "Rename the project", keys: [{ mod: true, control: true, code: "KeyR" }], enabled: inProject, run: (s) => s.renameProject() },
  { id: "change-icon", may: "edit", label: "Change Icon…", help: "Change the project's icon", keys: [{ mod: true, control: true, code: "KeyI" }], enabled: inProject, run: (s) => s.present({ kind: "projectIcon", projectId: project(s).id }) },
  { id: "new-lane", may: "edit", label: "New Lane…", keys: [{ mod: true, shift: true, code: "KeyL" }], enabled: inProject, run: (s) => s.newLane() },
  { id: "new-module", may: "edit", label: "New Module…", keys: [{ mod: true, control: true, code: "KeyM" }], enabled: inProject, run: (s) => s.present({ kind: "module" }) },
  { id: "export-project", label: "Export Project…", keys: [{ mod: true, alt: true, code: "KeyE" }], enabled: inProject, run: (s) => s.exportData(project(s).id) },
  {
    id: "archived-items",
    label: "Archived Work Items",
    keys: [{ mod: true, shift: true, code: "KeyH" }],
    enabled: inProject,
    checked: (s) => inProject(s) && s.view === "archived",
    run: (s) => s.setView(s.view === "archived" ? "board" : "archived"),
  },
  { id: "manage-projects", label: "Manage Projects…", keys: [{ mod: true, alt: true, code: "KeyP" }], enabled: ready, run: (s) => s.present({ kind: "manageProjects" }) },
  { id: "archive-project", may: "edit", label: "Archive Project…", keys: [{ mod: true, control: true, code: "KeyA" }], enabled: inProject, run: (s) => s.archiveProject() },
  {
    id: "delete-project", may: "deleteProject",
    label: "Delete Project…",
    // It always asks first. In a text field these keys delete text.
    keys: [
      { mod: true, shift: true, code: "Backspace" },
      { mod: true, shift: true, code: "Delete" },
    ],
    whileTyping: false,
    enabled: inProject,
    run: (s) => s.deleteProject(project(s)),
  },
  // Work Item
  { id: "open-task", may: "edit", label: "Open…", help: "Open the work item in the full sheet", keys: [{ mod: true, code: "KeyO" }], enabled: free, run: (s) => s.present({ kind: "editTask", taskId: s.selectedId! }) },
  { id: "rename-task", may: "edit", label: "Rename…", help: "Rename the work item", keys: [{ mod: true, shift: true, code: "KeyR" }], enabled: free, run: (s) => s.renameTask(selected(s)!) },
  {
    id: "copy-id",
    label: "Copy ID",
    help: "Copy the work item's ID",
    keys: [{ mod: true, shift: true, code: "KeyC" }],
    enabled: free,
    run: (s) => copyText(`${project(s).key}-${selected(s)!.number}`),
  },
  {
    id: "pin-task", may: "edit",
    label: (s) => (pinned(s) ? "Unpin from Sidebar" : "Pin to Sidebar"),
    help: "Pin the work item to the sidebar, or unpin it",
    keys: [{ mod: true, shift: true, code: "KeyP" }],
    enabled: free,
    run: (s) => (pinned(s) ? s.unpinItem("task", s.selectedId!) : s.pinItem("task", s.selectedId!)),
  },
  {
    id: "open-commit", needs: "desktop",
    label: "Open Commit",
    help: "Open the work item's commit",
    keys: [{ mod: true, alt: true, code: "KeyO" }],
    enabled: (s) => free(s) && Boolean(selected(s)?.commit_id),
    run: (s) => s.openCommit(selected(s)!),
  },
  {
    id: "copy-commit",
    label: "Copy Full Commit ID",
    keys: [{ mod: true, alt: true, code: "KeyC" }],
    enabled: (s) => free(s) && Boolean(selected(s)?.commit_id),
    run: (s) => copyText(selected(s)!.commit_id!),
  },
  {
    id: "add-link", may: "edit",
    label: "Add Link…",
    help: "Add a link to the selected work item",
    keys: [{ mod: true, code: "KeyL" }],
    whileTyping: false,
    enabled: free,
    // The selected item's panel opens its Add link form.
    run: () => window.dispatchEvent(new Event(ADD_LINK)),
  },
  {
    id: "next-lane", may: "edit",
    label: "Move to Next Lane",
    keys: [{ mod: true, code: "BracketRight" }],
    whileTyping: false,
    enabled: (s) => free(s) && laneIndex(s) + 1 < s.lanes.length,
    run: (s) => s.stepTaskLane(s.selectedId!, 1),
  },
  {
    id: "previous-lane", may: "edit",
    label: "Move to Previous Lane",
    keys: [{ mod: true, code: "BracketLeft" }],
    whileTyping: false,
    enabled: (s) => free(s) && laneIndex(s) > 0,
    run: (s) => s.stepTaskLane(s.selectedId!, -1),
  },
  {
    id: "mark-done", may: "edit",
    label: "Mark as Done",
    keys: [{ mod: true, code: "Enter" }],
    whileTyping: false,
    enabled: (s) => free(s) && selected(s)?.status !== "done" && s.lanes.some((lane) => lane.status === "done"),
    run: (s) => s.markDone(s.selectedId!),
  },
  {
    id: "release-task", may: "edit",
    label: "Release from Agent",
    keys: [{ mod: true, alt: true, code: "KeyL" }],
    enabled: (s) => free(s) && held(s),
    run: (s) => s.releaseTask(selected(s)!),
  },
  { id: "archive-task", may: "edit", label: "Archive Work Item", keys: [{ mod: true, shift: true, code: "KeyA" }], enabled: free, run: (s) => s.archiveTask(s.selectedId!) },
  {
    id: "delete-task", may: "edit",
    label: "Delete Work Item…",
    keys: [
      { code: "Delete", showOnly: true },
      { code: "Backspace", showOnly: true },
    ],
    whileTyping: false,
    enabled: free,
    run: (s) => s.deleteTask(selected(s)!),
  },
  // Window. macOS has its own Full Screen item and key.
  ...(IS_MAC
    ? []
    : [
        {
          id: "full-screen", needs: "desktop" as const,
          label: (s: State) => (s.fullScreen ? "Exit Full Screen" : "Full Screen"),
          help: "Fill the screen, or leave full screen",
          keys: [{ code: "F11" }],
          enabled: () => true,
          run: (s: State) => setFullScreen(!s.fullScreen),
        },
      ]),
  // The workspace, and its team server
  { id: "members", needs: "server", label: "Members…", enabled: ready, run: (s) => s.present({ kind: "members" }) },
  { id: "account", needs: "server", label: "Account…", enabled: ready, run: (s) => s.present({ kind: "settings", pane: "account" }) },
  { id: "new-workspace", needs: "browser", may: "createWorkspace", label: "New Workspace…", enabled: ready, run: newWorkspace },
  {
    id: "sign-out",
    needs: "browser",
    label: "Sign Out",
    enabled: ready,
    run: () => signOut().catch((failure) => useModel.setState({ error: failure.message })),
  },
  { id: "sync-now", needs: "replica", label: "Sync Now", enabled: ready, run: syncNow },
  { id: "sync-status", needs: "replica", label: "Sync Status…", enabled: ready, run: (s) => s.present({ kind: "sync" }) },
  { id: "refused-changes", needs: "replica", label: "Refused Changes…", enabled: ready, run: (s) => s.present({ kind: "refused" }) },
  { id: "add-workspace", needs: "adding", label: "Add Workspace…", enabled: ready, run: (s) => s.present({ kind: "addWorkspace" }) },
  { id: "join-server", needs: "adding", label: "Join a Team Server…", enabled: ready, run: (s) => s.present({ kind: "addWorkspace", way: "join" }) },
  { id: "host-server", needs: "adding", label: "Host a Team Server…", enabled: ready, run: (s) => s.present({ kind: "addWorkspace", way: "host" }) },
  { id: "hosting", needs: "adding", label: "Hosting Settings…", enabled: ready, run: (s) => s.present({ kind: "settings", pane: "hosting" }) },
  { id: "share-workspace", needs: "local", label: "Share This Workspace…", enabled: ready, run: (s) => s.present({ kind: "shareWorkspace" }) },
  { id: "leave-server", needs: "replica", label: "Leave Server…", enabled: ready, run: (s) => s.present({ kind: "leaveServer" }) },
  // Help
  { id: "shortcuts", label: "Keyboard Shortcuts…", keys: [{ mod: true, code: "Slash" }], enabled: () => true, run: (s) => s.present({ kind: "shortcuts" }) },
];

/**
 * The commands of the app as it runs here. On the desktop the ones about a team server are always among
 * them, and work while a workspace of one is open: the menu bar keeps its items.
 */
export const COMMANDS = ALL.filter(({ needs }) => !needs || needs === "server" || (needs === "browser" ? server : desktop));

/** True when the user may run the command and it makes sense now. */
export const isEnabled = (command: Command, state: State) => !state.gate && (!command.needs || has(state, command.needs)) && (!command.may || state.may(command.may)) && command.enabled(state);

const BY_ID = new Map(COMMANDS.map((command) => [command.id, command]));

/** The menu bar: menus of command ids, separators (null), submenus, and the system's own items. */
function menus(): { title: string; items: Entry[] }[] {
  const go = { submenu: "Go to Project", items: Array.from({ length: 9 }, (_, index) => `go-project-${index + 1}`) };
  const swimlanes = { submenu: "Swimlanes", items: SWIMLANES.map(({ by }) => `swimlanes-${by}`), enabled: inProject };
  const app = IS_MAC
    ? [{ title: "OpenBoard", items: [{ native: "about" }, null, "settings", null, { native: "services" }, null, { native: "hide" }, { native: "hideOthers" }, { native: "showAll" }, null, { native: "quit" }] }]
    : [];
  const edit = IS_MAC
    ? [{ title: "Edit", items: [{ native: "undo" }, { native: "redo" }, null, { native: "cut" }, { native: "copy" }, { native: "paste" }, { native: "selectAll" }] }]
    : [];
  return [
    ...app,
    { title: "File", items: ["new-task", "new-project", null, "import", "export", null, "back-up", "show-backups", null, "connectors", "run-connectors", ...(IS_MAC ? [] : [null, "settings", null, { native: "quit" }])] },
    ...edit,
    { title: "View", items: ["search", null, "home", ...TABS.map((tab) => `tab-${tab.view}`), null, "next-project", "previous-project", "all-projects", go, null, swimlanes, "commit-date", "page-frame", "sidebar"] },
    { title: "Project", items: ["project-settings", "edit-theme", "change-icon", "rename-project", null, "new-lane", "new-module", null, "export-project", "archived-items", "manage-projects", null, "archive-project", "delete-project"] },
    { title: "Work Item", items: ["open-task", "rename-task", "copy-id", "pin-task", "add-link", null, "open-commit", "copy-commit", null, "next-lane", "previous-lane", "mark-done", null, "release-task", "archive-task", "delete-task"] },
    { title: "Workspace", items: ["add-workspace", "join-server", "host-server", null, "share-workspace", "members", "account", null, "sync-now", "sync-status", "refused-changes", null, "hosting", "leave-server"] },
    { title: "Window", items: [{ native: "minimize" }, { native: "maximize" }, null, IS_MAC ? { native: "fullscreen" } : "full-screen"] },
    { title: "Help", items: ["shortcuts", ...(IS_MAC ? [] : [null, { native: "about" }])] },
  ];
}

const KEY_NAMES: Record<string, [mac: string, other: string]> = {
  ArrowLeft: ["←", "Left"],
  ArrowRight: ["→", "Right"],
  Enter: ["↩", "Enter"],
  Delete: ["⌦", "Delete"],
  Backspace: ["⌫", "Backspace"],
  Comma: [",", ","],
  Slash: ["/", "/"],
  BracketLeft: ["[", "["],
  BracketRight: ["]", "]"],
};

function keyName(code: string): string {
  const named = KEY_NAMES[code];
  if (named) return named[IS_MAC ? 0 : 1];
  return code.replace(/^Key|^Digit/, "");
}

/**
 * Keys a browser keeps for its own windows, tabs, address bar and developer tools, on some systems
 * even when a page asks for them.
 */
const TAKEN = [
  /^mod\+(Key[NTWL]|Digit\d)$/,
  /^mod\+shift\+(Key[ACINPRTW]|Backspace|Delete)$/,
  ...(IS_MAC ? [/^mod\+alt\+(Arrow(Left|Right)|Key[CI])$/] : []),
  // Tabs on Linux.
  ...(navigator.userAgent.includes("Linux") ? [/^control\+Digit\d$/] : []),
];
const taken = (key: Key) => {
  const combination = [key.mod && "mod", key.control && "control", key.alt && "alt", key.shift && "shift", key.code].filter(Boolean).join("+");
  return TAKEN.some((each) => each.test(combination));
};

const usable = (key: Key) => (IS_MAC || !key.macOnly) && (desktop ? !key.browserOnly : !taken(key));

/** How a key reads in a menu or a tooltip: `⌥⌘E` on macOS, `Ctrl+Alt+E` elsewhere. */
export function shortcutText(key: Key): string {
  if (IS_MAC) return `${key.control ? "⌃" : ""}${key.alt ? "⌥" : ""}${key.shift ? "⇧" : ""}${key.mod ? "⌘" : ""}${keyName(key.code)}`;
  const parts = [key.mod && "Ctrl", (key.alt || key.control) && "Alt", key.shift && "Shift", keyName(key.code)];
  return parts.filter(Boolean).join("+");
}

/** The key in Tauri's accelerator syntax, for the menus that register it (macOS, Linux). */
function accelerator(key: Key): string | null {
  if (key.showOnly) return null;
  const parts = IS_MAC
    ? [key.mod && "Cmd", key.control && "Ctrl", key.alt && "Alt", key.shift && "Shift"]
    : [key.mod && "Ctrl", (key.alt || key.control) && "Alt", key.shift && "Shift"];
  return [...parts.filter(Boolean), key.code].join("+");
}

/** The first shortcut of a command, as shown; null when it has none here. */
export function commandShortcut(id: string): string | null {
  const key = BY_ID.get(id)?.keys?.find(usable);
  return key ? shortcutText(key) : null;
}

/** A tooltip with the command's shortcut after it: `Home (Ctrl+0)`. */
export function withShortcut(text: string, id: string): string {
  const shortcut = commandShortcut(id);
  return shortcut ? `${text} (${shortcut})` : text;
}

function matches(key: Key, event: KeyboardEvent): boolean {
  if (!usable(key)) return false;
  const mod = IS_MAC ? event.metaKey : event.ctrlKey;
  const alt = IS_MAC ? event.altKey === Boolean(key.alt) && event.ctrlKey === Boolean(key.control) : event.altKey === Boolean(key.alt || key.control) && !event.metaKey;
  if (mod !== Boolean(key.mod) || event.shiftKey !== Boolean(key.shift) || !alt) return false;
  // Letters by the character typed, so the shortcut follows the keyboard layout; anything else by
  // the physical key.
  // On Windows and Linux a character typed with AltGr (Ctrl+Alt) isn't a shortcut: Ctrl+Alt+E
  // typing € stays typing. On macOS ⌥ changes the character, so it goes by the key there.
  const letter = /^Key[A-Z]$/.test(key.code) ? key.code.slice(3).toLowerCase() : null;
  if (!letter || (IS_MAC && key.alt)) return event.code === key.code;
  return event.key.length === 1 ? event.key.toLowerCase() === letter : event.code === key.code;
}

export function label(command: Command, state: State): string {
  return typeof command.label === "string" ? command.label : command.label(state);
}

/** What the shell draws: every menu with each item's text, shortcut, and state. */
export function menuSpec(state: State) {
  const entry = (item: Entry): unknown => {
    if (item === null) return { kind: "separator" };
    if (typeof item === "object" && "native" in item) return { kind: "native", role: item.native };
    if (typeof item === "object") {
      const items = item.items.filter((each) => typeof each !== "string" || label(BY_ID.get(each)!, state));
      return { kind: "submenu", title: item.submenu, enabled: (item.enabled?.(state) ?? true) && items.length > 0, items: items.map(entry) };
    }
    const command = BY_ID.get(item)!;
    const key = command.keys?.find(usable);
    return {
      kind: "item",
      id: command.id,
      label: label(command, state),
      shortcut: key ? shortcutText(key) : null,
      accelerator: key ? accelerator(key) : null,
      enabled: isEnabled(command, state),
      checked: command.checked ? command.checked(state) : null,
    };
  };
  return { menus: menus().map((menu) => ({ title: menu.title, items: menu.items.map(entry) })) };
}

/** The last run, so one press that reaches the page and the menu both runs once. */
let last = { id: "", source: "", at: 0 };

/** Runs a command when it's enabled; false when it isn't (or was just run from the other source). */
export function runCommand(id: string, source: "menu" | "key" = "menu"): boolean {
  const command = BY_ID.get(id);
  const state = useModel.getState();
  if (!command || !isEnabled(command, state)) return false;
  const now = performance.now();
  if (last.id === id && last.source !== source && now - last.at < 400) return true;
  last = { id, source, at: now };
  command.run(state);
  return true;
}

/** Runs the command a key press is the shortcut of. True when the press was used. */
export function commandKey(event: KeyboardEvent, typing: boolean): boolean {
  for (const command of COMMANDS) {
    if (typing && command.whileTyping === false) continue;
    if (command.keys?.some((key) => !(typing && key.notTyping) && matches(key, event)) && runCommand(command.id, "key")) {
      event.preventDefault();
      return true;
    }
  }
  return false;
}

/**
 * Keeps the native menu in step with the app and runs what is chosen in it. Returns a cleanup.
 * A browser has no menu bar of the app's.
 */
export function connectMenu(): () => void {
  if (!desktop) return () => {};
  let sent = "";
  const send = () => {
    const spec = JSON.stringify(menuSpec(useModel.getState()));
    if (spec === sent) return;
    sent = spec;
    invoke("set_menu", { spec: JSON.parse(spec) }).catch((error) => console.error("menu", error));
  };
  send();
  const unsubscribe = useModel.subscribe(send);
  const unlisten = listen<string>("menu", (event) => runCommand(event.payload, "menu"));
  return () => {
    unsubscribe();
    unlisten.then((stop) => stop());
  };
}

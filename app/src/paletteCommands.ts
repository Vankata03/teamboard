import { Command, COMMANDS, commandShortcut, isEnabled, label } from "./commands";
import { Priority, Task } from "./backend/types";
import { Layout, Swimlanes } from "./display";
import { desktop, State, useModel } from "./model";
import { words } from "./settingsCatalog";

// The commands Ctrl+K (⌘K) runs, as the Mac app's PaletteCommands.swift: every command of the menu
// bar that makes sense now, named after the project or work item it would change, and one each for
// every project, lane, priority, layout and swimlane choice. A command added to `commands.ts` shows
// here too, under its menu name unless `NAMES` has a better one.

export interface PaletteCommand {
  id: string;
  title: string;
  shortcut: string | null;
  keywords: string;
  run(): unknown;
}

/** What the names below mention: the project the window shows (or showed before Home), the item selected in it. */
interface Names {
  state: State;
  project: string;
  task: string;
  agent: string;
}

/** Titles, and more words to find a command by; the menu's own label and help are words too. */
const NAMES: Record<string, [title: string | ((names: Names) => string), keywords?: string]> = {
  "new-task": ["New work item", "create add task issue"],
  "new-project": ["New project", "create add space"],
  import: ["Import data", "json file"],
  export: ["Export all data", "json file"],
  "back-up": ["Back up now", "backup"],
  "show-backups": ["Show backups", "folder"],
  connectors: ["Connectors", "show sync integration settings"],
  "run-connectors": ["Run all connectors", "sync now"],
  settings: ["Settings", "preferences options"],
  home: ["Go to Home"],
  "tab-overview": ["Go to Overview", "show"],
  "tab-board": ["Go to Board", "show work items"],
  "tab-modules": ["Go to Modules", "show"],
  "tab-labels": ["Go to Labels", "show"],
  "next-project": ["Next project", "switch"],
  "previous-project": ["Previous project", "switch"],
  "commit-date": [({ state }) => `${state.settings.showCommitDate ? "Hide" : "Show"} commit dates`, "toggle git"],
  sidebar: [({ state }) => `${state.sidebarHidden ? "Show" : "Hide"} the sidebar`, "toggle"],
  "all-projects": ["All projects", "list switch find"],
  "page-frame": [({ state }) => `${state.settings.pageFrame ? "Hide" : "Show"} page frame`, "toggle border"],
  "full-screen": [({ state }) => (state.fullScreen ? "Exit full screen" : "Full screen"), "toggle window"],
  "project-settings": [({ project }) => `Project settings for ${project}`, "key labels repository"],
  "edit-theme": [({ project }) => `Edit theme of ${project}`, "color colour gradient grain"],
  "rename-project": [({ project }) => `Rename ${project}`, "project"],
  "change-icon": [({ project }) => `Change icon of ${project}`, "emoji symbol"],
  "new-lane": [({ project }) => `New lane in ${project}`, "create add column"],
  "new-module": [({ project }) => `New module in ${project}`, "create add"],
  "export-project": [({ project }) => `Export ${project}`, "project json file"],
  "archived-items": [({ project }) => `Archived work items in ${project}`, "show restore"],
  "manage-projects": ["Manage projects", "archive restore reorder"],
  "archive-project": [({ project }) => `Archive ${project}`, "project"],
  "delete-project": [({ project }) => `Delete ${project}`, "project remove"],
  "open-task": [({ task }) => `Open ${task} in the full sheet`, "edit expand task"],
  "rename-task": [({ task }) => `Rename ${task}`, "title task"],
  "copy-id": [({ task }) => `Copy the ID of ${task}`, "task"],
  "pin-task": [({ state, task }) => (state.pins.some((pin) => pin.item_id === state.selectedId) ? `Unpin ${task} from the sidebar` : `Pin ${task} to the sidebar`), "task"],
  "add-link": [({ task }) => `Add a link to ${task}`, "blocks relates evidence dependency"],
  "open-commit": [({ task }) => `Open the commit of ${task}`, "git"],
  "copy-commit": [({ task }) => `Copy the full commit ID of ${task}`, "git hash"],
  "next-lane": [({ task }) => `Move ${task} to the next lane`, "status"],
  "previous-lane": [({ task }) => `Move ${task} to the previous lane`, "status"],
  "mark-done": [({ task }) => `Mark ${task} as done`, "complete finish close"],
  "release-task": [({ task, agent }) => `Release ${task} from ${agent}`, "agent claim unclaim"],
  "archive-task": [({ task }) => `Archive ${task}`, "hide remove task"],
  "delete-task": [({ task }) => `Delete ${task}`, "remove task"],
  members: ["Members", "invite people team roles access workspace"],
  account: ["Account", "name password profile"],
  "new-workspace": ["New workspace", "create add"],
  "sign-out": ["Sign out", "log out leave"],
  "sync-now": ["Sync now", "send refresh server team"],
  "sync-status": ["Sync status", "offline server team"],
  "refused-changes": ["Refused changes", "sync edits lost server"],
  "add-workspace": ["Add workspace", "create new"],
  "join-server": ["Join a team server", "invite link sign in workspace"],
  "host-server": ["Host a team server", "share invite people"],
  hosting: ["Hosting settings", "server port address awake"],
  "share-workspace": ["Share this workspace", "team server upload invite people"],
  "leave-server": ["Leave server", "stop sync team"],
  shortcuts: ["Keyboard shortcuts", "keys help"],
};

/** Not from the table: the palette itself, and runs that get a command for each project or choice. */
const LEFT_OUT = /^(search$|go-project-|swimlanes-)/;

const LAYOUTS: { layout: Layout; title: string }[] = [
  { layout: "board", title: "Show work items as a board" },
  { layout: "list", title: "Show work items as a list" },
];
const SWIMLANES: { by: Swimlanes; title: string }[] = [
  { by: "none", title: "None" },
  { by: "module", title: "Module" },
  { by: "priority", title: "Priority" },
  { by: "label", title: "Label" },
];
const PRIORITIES: { priority: Priority; title: string }[] = [
  { priority: "urgent", title: "Urgent" },
  { priority: "high", title: "High" },
  { priority: "medium", title: "Medium" },
  { priority: "low", title: "Low" },
  { priority: "none", title: "None" },
];

const now = useModel.getState;

/** Every command that makes sense right now. */
export function paletteCommands(state: State): PaletteCommand[] {
  const project = state.projects.find((each) => each.id === state.projectId);
  const task: Task | undefined = state.home ? undefined : state.tasks.find((each) => each.id === state.selectedId);
  const taskId = task ? `${project?.key ?? ""}-${task.number}` : "";
  const names: Names = { state, project: project?.name ?? "", task: taskId, agent: task?.agent ?? "" };

  // As they'll be when the palette has closed; and on Home, a project's commands open it first.
  const closed: State = { ...state, presentation: null };
  const inProject: State = { ...closed, home: false, selectedId: null };
  const openFirst = async () => {
    if (now().home && project) await now().openProject(project.id);
  };
  const fromTable = (command: Command): PaletteCommand[] => {
    const here = isEnabled(command, closed);
    if (LEFT_OUT.test(command.id) || (command.id === "archived-items" && !state.home && state.view === "archived")) return [];
    if (!here && !(state.home && project && isEnabled(command, inProject))) return [];
    const [title, keywords = ""] = NAMES[command.id] ?? [(command.help ?? label(command, state)).replace(/…$/, "")];
    return [
      {
        id: command.id,
        title: typeof title === "string" ? title : title(names),
        shortcut: commandShortcut(command.id),
        keywords: `${keywords} ${label(command, state)} ${command.help ?? ""}`,
        run: async () => {
          if (!here) await openFirst();
          command.run(now());
        },
      },
    ];
  };

  const commands = COMMANDS.flatMap(fromTable);
  const add = (id: string, title: string, keywords: string, run: () => unknown, shortcut: string | null = null) => commands.push({ id, title, keywords, run, shortcut });

  if (project) {
    const showBoard = async (display: Partial<State["display"]>) => {
      now().setDisplay({ ...now().display, ...display });
      await openFirst();
      now().setView("board");
    };
    for (const { layout, title } of LAYOUTS) add(`layout-${layout}`, title, "view layout", () => showBoard({ layout }));
    for (const { by, title } of SWIMLANES) add(`swimlanes-${by}`, `Swimlanes: ${title}`, "board group rows", () => showBoard({ swimlanes: by, layout: "board" }), commandShortcut(`swimlanes-${by}`));
  }
  state.projects.forEach((each, index) => {
    if (each.id !== project?.id || state.home) add(`switch-${each.id}`, `Switch to ${each.name}`, `${each.key} go project space`, () => now().openProject(each.id), commandShortcut(`go-project-${index + 1}`));
  });
  if (task && state.may("edit")) {
    for (const lane of state.lanes) if (lane.id !== task.lane_id) add(`lane-${lane.id}`, `Move ${taskId} to ${lane.name}`, "status lane", () => now().moveTask(task.id, lane.id, 0));
    for (const { priority, title } of PRIORITIES) if (priority !== task.priority) add(`priority-${priority}`, `Set ${taskId} priority to ${title}`, "important", () => now().editTask(task.id, { priority }));
  }
  for (const each of state.workspaces?.workspaces ?? []) {
    if (each.id !== state.workspaces?.current) add(`workspace-${each.id}`, `Switch to the workspace ${each.name}`, "open team", () => now().openWorkspace(each.id));
  }
  if (desktop) add("data-file", "Show data file", "sqlite database folder", () => now().showDataFile());
  return commands;
}

/** The commands a query finds: every word starts a word of the title or keywords, titles first. */
export function matchingCommands(query: string, commands: PaletteCommand[]): PaletteCommand[] {
  const wanted = words(query);
  if (!wanted.length) return [];
  const matches = (text: string) => {
    const has = words(text);
    return wanted.every((word) => has.some((each) => each.startsWith(word)));
  };
  const inTitle = commands.filter((command) => matches(command.title));
  return [...inTitle, ...commands.filter((command) => !inTitle.includes(command) && matches(`${command.title} ${command.keywords}`))].slice(0, 12);
}

/** True for a query that starts like a command ("move", "new", "hide"): the commands then come first. */
export function startsLikeCommand(query: string, found: PaletteCommand[]): boolean {
  const [first] = words(query);
  return first !== undefined && found.some((command) => words(command.title)[0]?.startsWith(first));
}

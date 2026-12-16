import { useEffect, useRef } from "react";
import { Board, laneMenuItems } from "./board/Board";
import { DisplayMenu, FilterMenu } from "./components/BoardControls";
import { NewTaskSheet } from "./components/NewTaskSheet";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { ProjectContextMenu, projectMenuItems } from "./components/ProjectMenu";
import { ManageProjectsDialog, ModuleDialog, projectIcon, ProjectSettingsDialog } from "./components/ProjectDialogs";
import { SettingsDialog } from "./components/SettingsDialog";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { SidebarSections } from "./components/SidebarSections";
import { TaskMenu } from "./components/TaskMenu";
import { SwimlaneMove } from "./backend/types";
import { filtering, storeIndex, visibleTasks } from "./display";
import { LabelsView } from "./views/LabelsView";
import { ModulesView } from "./views/ModulesView";
import { HomeView } from "./views/HomeView";
import { OverviewView } from "./views/OverviewView";
import { ConfirmDialog, ImportChoiceDialog, MessageDialog, PromptDialog } from "./components/Dialogs";
import { ContextMenu, Menu } from "./components/Menu";
import { SearchPalette } from "./components/SearchPalette";
import { IS_MAC, isMod, MOD } from "./platform";
import { ArchivedView } from "./views/ArchivedView";
import { TABS, useModel } from "./model";
import { Setup } from "./setup/Setup";
import { TaskPanel } from "./TaskPanel";
import { ADD_LINK } from "./components/Links";
import { ThemeEditor } from "./components/ThemeEditor";
import { useWindowTint } from "./theme";
import { ListView } from "./views/ListView";

export default function App() {
  const model = useModel();
  const { workspaces, projects, projectId, lanes, tasks, labels, modules, blocked, display, filters, view, home, selectedId, presentation, error, sidebarHidden, sidebarWidth } = model;

  useEffect(() => {
    useModel.getState().start();
    const timer = window.setInterval(() => useModel.getState().poll(), 1000);
    // Hourly, so a window left open for days still backs up daily.
    const backups = window.setInterval(() => {
      const state = useModel.getState();
      if (state.settings.automaticBackups && state.workspaces?.current) state.backupIfDue();
    }, 3_600_000);
    window.addEventListener("keydown", shortcuts);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(backups);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);
  const tint = useWindowTint(home ? undefined : projects.find((p) => p.id === projectId), model.settings.themeTint, model.settings.appearance);

  if (!workspaces) return <div className="window" />;
  if (!workspaces.current) return <Setup />;
  if (presentation?.kind === "addWorkspace") return <Setup onCancel={() => model.present(null)} />;

  const project = home ? undefined : projects.find((p) => p.id === projectId);
  const selected = tasks.find((task) => task.id === selectedId);
  const current = workspaces.workspaces.find((w) => w.id === workspaces.current);
  const shown = visibleTasks(tasks, lanes, filters, display);
  const boardLanes = display.backlog ? lanes : lanes.filter((lane) => lane.status !== "backlog");
  const scope = modules.find((m) => m.id === filters.module);
  // The board reports a drop as the lane's shown order; the store wants an index in the whole lane.
  const menu = (task: { id: string }, x: number, y: number) => model.present({ kind: "taskMenu", taskId: task.id, x, y });
  const move = (id: string, laneId: string, order: string[], swimlane: SwimlaneMove | null) => {
    const all = tasks.filter((task) => task.lane_id === laneId).sort((a, b) => a.sort_order - b.sort_order).map((task) => task.id);
    model.moveTask(id, laneId, storeIndex(id, order, all), swimlane);
  };

  return (
    <div className={`window${tint.window ? " tinted" : ""}`} style={tint.window}>
      <nav className={`sidebar${tint.sidebarClass}`} aria-label="Projects" hidden={sidebarHidden} style={{ width: sidebarWidth }}>
        <WorkspaceSwitcher />
        <button className={`sidebar-row${home ? " current" : ""}`} onClick={model.goHome} title={`Home (${MOD}0)`}>
          <span className="sidebar-key">⌂</span>
          Home
        </button>
        <div className="sidebar-title">
          Projects
          <button className="button icon small" title="New project" aria-label="New project" onClick={model.newProject}>
            +
          </button>
        </div>
        {projects.map((p) => (
          <button
            key={p.id}
            className={`sidebar-row${!home && p.id === projectId ? " current" : ""}`}
            onClick={() => model.openProject(p.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              model.present({ kind: "projectMenu", projectId: p.id, x: event.clientX, y: event.clientY });
            }}
          >
            <span className={`sidebar-key project-mark color-${p.color}`}>{projectIcon(p.icon) || <span className="swatch" />}</span>
            {p.name}
            <span className="sidebar-key trailing">{p.key}</span>
          </button>
        ))}
        {projects.length === 0 && <div className="empty">No projects in {current?.name ?? "this workspace"} yet.</div>}
        {!home && <SidebarSections />}
        <div className="sidebar-footer">
          <button className="button small" title={`Settings (${MOD},)`} onClick={() => model.present({ kind: "settings" })}>
            Settings
          </button>
          <button className="button small" title={`Hide the sidebar (${MOD}S)`} onClick={model.toggleSidebar}>
            Hide
          </button>
        </div>
      </nav>
      {!sidebarHidden && <SidebarHandle />}
      <main className="page" style={tint.page}>
        <header className="page-header">
          {sidebarHidden && (
            <button className="button small" title={`Show the sidebar (${MOD}S)`} onClick={model.toggleSidebar}>
              Sidebar
            </button>
          )}
          {!home && <h1>{project?.name ?? current?.name}</h1>}
          {project && (
            <div className="toolbar">
              <div className="tabs" role="tablist">
                {TABS.map((each, index) => (
                  <button
                    key={each.view}
                    role="tab"
                    aria-selected={view === each.view}
                    className={`tab${view === each.view ? " current" : ""}`}
                    title={`${each.label} (${MOD}${index + 1})`}
                    onClick={() => model.setView(each.view)}
                  >
                    {each.label}
                  </button>
                ))}
              </div>
              {view === "board" && (
                <>
                  {scope && (
                    <span className="scope-chip">
                      {scope.name}
                      <button aria-label={`Leave the module ${scope.name}`} onClick={() => model.setFilters({ ...filters, module: null })}>
                        ✕
                      </button>
                    </span>
                  )}
                  <FilterMenu />
                  <DisplayMenu />
                </>
              )}
              <button className="button" onClick={() => model.createTask()} title={`New work item (${MOD}N)`}>
                New work item
              </button>
              <Menu
                label="⋯"
                title="Project actions"
                items={projectMenuItems(project)}
              />
            </div>
          )}
        </header>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {home && <HomeView />}
        {project &&
          (view === "board" && display.layout === "board" ? (
            <Board
              project={project}
              lanes={boardLanes}
              tasks={shown}
              labels={labels}
              modules={modules}
              display={display}
              blocked={blocked}
              onMenu={menu}
              filtered={filtering(filters)}
              selectedId={selectedId ?? undefined}
              onSelect={(task) => model.select(task.id)}
              onMove={move}
            />
          ) : view === "overview" ? (
            <OverviewView project={project} />
          ) : view === "archived" ? (
            <ArchivedView project={project} />
          ) : view === "modules" ? (
            <ModulesView />
          ) : view === "labels" ? (
            <LabelsView />
          ) : (
            <ListView project={project} lanes={lanes} tasks={shown} labels={labels} modules={modules} display={display} selectedId={selectedId} onSelect={(task) => model.select(task.id)} onMenu={menu} />
          ))}
      </main>
      {selected && project && <TaskPanel key={selected.id} task={selected} projectKey={project.key} />}
      {presentation?.kind === "search" && <SearchPalette />}
      {presentation?.kind === "prompt" && <PromptDialog key={presentation.title} prompt={presentation} />}
      {presentation?.kind === "confirm" && <ConfirmDialog confirm={presentation} />}
      {presentation?.kind === "projectSettings" && <ProjectSettingsDialog />}
      {presentation?.kind === "themeEditor" && <ThemeEditor />}
      {presentation?.kind === "manageProjects" && <ManageProjectsDialog />}
      {presentation?.kind === "module" && <ModuleDialog module={presentation.module} />}
      {presentation?.kind === "settings" && <SettingsDialog />}
      {presentation?.kind === "newTask" && <NewTaskSheet laneId={presentation.laneId} />}
      {presentation?.kind === "editTask" && tasks.some((task) => task.id === presentation.taskId) && (
        <NewTaskSheet key={presentation.taskId} task={tasks.find((task) => task.id === presentation.taskId)} />
      )}
      {presentation?.kind === "taskMenu" && <TaskMenu taskId={presentation.taskId} x={presentation.x} y={presentation.y} />}
      {presentation?.kind === "laneMenu" && lanes.some((lane) => lane.id === presentation.laneId) && (
        <ContextMenu
          label={`${lanes.find((lane) => lane.id === presentation.laneId)!.name} lane actions`}
          items={laneMenuItems(lanes.find((lane) => lane.id === presentation.laneId)!)}
          x={presentation.x}
          y={presentation.y}
          onClose={() => model.present(null)}
        />
      )}
      {presentation?.kind === "importChoice" && <ImportChoiceDialog path={presentation.path} />}
      {presentation?.kind === "shortcuts" && <ShortcutsDialog />}
      {presentation?.kind === "newProject" && <NewProjectDialog />}
      {presentation?.kind === "projectMenu" && <ProjectContextMenu projectId={presentation.projectId} x={presentation.x} y={presentation.y} />}
      {presentation?.kind === "message" && <MessageDialog title={presentation.title} message={presentation.message} />}
    </div>
  );
}

/** The sidebar's right edge: drag to resize it (210 to 320 pixels, kept between launches). */
function SidebarHandle() {
  const setWidth = useModel((state) => state.setSidebarWidth);
  const start = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      className="sidebar-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: useModel.getState().sidebarWidth };
      }}
      onPointerMove={(event) => start.current && setWidth(start.current.width + event.clientX - start.current.x)}
      onPointerUp={() => (start.current = null)}
    />
  );
}

function WorkspaceSwitcher() {
  const workspaces = useModel((state) => state.workspaces);
  const openWorkspace = useModel((state) => state.openWorkspace);
  const present = useModel((state) => state.present);
  if (!workspaces) return null;
  const ADD = "__add__";
  return (
    <label className="workspace-switcher">
      <span className="visually-hidden">Workspace</span>
      <select
        value={workspaces.current ?? ""}
        disabled={workspaces.pinned}
        title={workspaces.pinned ? "Started on one store (OPENBOARD_STORE)" : undefined}
        onChange={(event) => (event.target.value === ADD ? present({ kind: "addWorkspace" }) : openWorkspace(event.target.value))}
      >
        {workspaces.workspaces.map((workspace) => (
          <option key={workspace.id} value={workspace.id}>
            {workspace.name}
          </option>
        ))}
        <option value={ADD}>Add workspace…</option>
      </select>
    </label>
  );
}

/**
 * Window-wide shortcuts. A shortcut that types (plain keys) never fires inside a text field;
 * ⌘/Ctrl shortcuts do, as menu shortcuts would.
 */
function shortcuts(event: KeyboardEvent) {
  const model = useModel.getState();
  const typing = (event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], .cm-editor");
  const ready = Boolean(model.workspaces?.current);
  // Projects by number: ⌃1–9 on macOS, Alt+1–9 elsewhere (Ctrl+1–4 are the tabs).
  const projectKey = IS_MAC ? event.ctrlKey && !event.metaKey && !event.altKey : event.altKey && !event.ctrlKey && !event.metaKey;
  if (ready && projectKey && !event.shiftKey && /^Digit[1-9]$/.test(event.code)) {
    const project = model.projects[Number(event.code.slice(5)) - 1];
    if (project) model.openProject(project.id);
    event.preventDefault();
  } else if (ready && isMod(event) && event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
    model.stepProject(event.key === "ArrowLeft" ? -1 : 1);
    event.preventDefault();
  } else if (isMod(event) && event.altKey && !event.shiftKey && event.code === "KeyL" && !model.presentation && model.selectedId && !model.home) {
    // ⌥⌘L / Ctrl+Alt+L: release the selected item from the agent holding it.
    const task = model.tasks.find((each) => each.id === model.selectedId);
    if (task?.agent && (task.agent_session === "working" || task.agent_session === "blocked")) model.releaseTask(task);
    event.preventDefault();
  } else if (isMod(event) && !event.shiftKey && !event.altKey && event.code === "KeyL" && !typing && !model.presentation && model.selectedId && !model.home) {
    // ⌘L / Ctrl+L: the selected item's Add link form, in its panel.
    window.dispatchEvent(new Event(ADD_LINK));
    event.preventDefault();
  } else if (ready && isMod(event) && event.shiftKey && !event.altKey && event.code === "KeyT" && model.projectId && !model.home) {
    model.present(model.presentation?.kind === "themeEditor" ? null : { kind: "themeEditor" });
    event.preventDefault();
  } else if (isMod(event) && !event.shiftKey && !event.altKey && !typing && !model.presentation && model.selectedId && !model.home && ["BracketLeft", "BracketRight", "Enter"].includes(event.code)) {
    // The selected item to the lane on the left or right, or to Done.
    if (event.code === "Enter") model.markDone(model.selectedId);
    else model.stepTaskLane(model.selectedId, event.code === "BracketLeft" ? -1 : 1);
    event.preventDefault();
  } else if (isMod(event) && !event.shiftKey && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === ",") model.present({ kind: "settings" });
    else if (key === "/") model.present({ kind: "shortcuts" });
    else if (key === "o" && model.selectedId && !model.presentation) model.present({ kind: "editTask", taskId: model.selectedId });
    else if (key === "s") model.toggleSidebar();
    else if (key === "0" && ready) model.goHome();
    else if (key === "k") model.present(model.presentation?.kind === "search" ? null : { kind: "search" });
    else if (key === "n" && ready && model.projectId && !model.home) model.createTask();
    else if (key >= "1" && key <= String(TABS.length) && model.projectId) model.setView(TABS[Number(key) - 1].view);
    else return;
    event.preventDefault();
  } else if ((event.key === "Delete" || event.key === "Backspace") && !typing && !model.presentation && model.selectedId) {
    const task = model.tasks.find((each) => each.id === model.selectedId);
    if (task) model.deleteTask(task);
  } else if (event.key === "Escape" && !typing) {
    if (model.presentation) model.present(null);
    else if (model.selectedId) model.select(null);
  }
}

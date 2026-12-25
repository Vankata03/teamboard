import { CSSProperties, useEffect } from "react";
import { Board, laneMenuItems } from "./board/Board";
import { DisplayMenu, FilterMenu } from "./components/BoardControls";
import { NewTaskSheet } from "./components/NewTaskSheet";
import { CommitDialog } from "./components/CommitDialog";
import { ProjectTitle } from "./components/ProjectTitle";
import { ProjectContextMenu, projectMenuItems } from "./components/ProjectMenu";
import { ManageProjectsDialog } from "./components/ManageProjectsDialog";
import { ProjectList } from "./components/ProjectList";
import { ModuleDialog, ProjectIconDialog, ProjectSettingsDialog } from "./components/ProjectDialogs";
import { ConnectorQuestionDialog, ConnectorsDialog } from "./components/ConnectorsDialog";
import { SettingsDialog } from "./components/SettingsDialog";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { Sidebar, ThemeBlend } from "./components/Sidebar";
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
import { IS_MAC, MOD } from "./platform";
import { pageOf, projectOfPage, usePager } from "./pager";
import { DRAG_REGION, followFullScreen } from "./window";
import { commandKey, connectMenu } from "./commands";
import { ArchivedView } from "./views/ArchivedView";
import { TABS, useModel } from "./model";
import { LaunchFailure } from "./setup/LaunchFailure";
import { Setup } from "./setup/Setup";
import { TaskPanel } from "./TaskPanel";
import { ThemeEditor } from "./components/ThemeEditor";
import { useWindowTint } from "./theme";
import { ListView } from "./views/ListView";

export default function App() {
  const model = useModel();
  const { workspaces, projects, projectId, lanes, tasks, labels, modules, blocked, display, filters, view, home, selectedId, presentation, error, sidebarHidden, settings } = model;
  // The page the sidebar rests on: a slide blends its theme into the next one's, then hands over.
  const anchor = usePager((state) => state.anchor);
  const leavingDraft = usePager((state) => state.leavingDraft);

  useEffect(() => {
    useModel.getState().start();
    const timer = window.setInterval(() => useModel.getState().poll(), 1000);
    // Hourly, so a window left open for days still backs up daily.
    const backups = window.setInterval(() => {
      const state = useModel.getState();
      if (state.settings.automaticBackups && state.workspaces?.current) state.backupIfDue();
    }, 3_600_000);
    window.addEventListener("keydown", shortcuts);
    const disconnectMenu = connectMenu();
    const unfollow = followFullScreen();
    return () => {
      unfollow();
      disconnectMenu();
      window.clearInterval(timer);
      window.clearInterval(backups);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);
  const tint = useWindowTint(projectOfPage(anchor ?? pageOf(model), model, leavingDraft), settings.themeTint, settings.appearance);

  if (!workspaces) return error ? <LaunchFailure failure={null} /> : <div className="window" />;
  if (workspaces.failure) return <LaunchFailure failure={workspaces.failure} />;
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

  const framed = settings.pageFrame && !(model.fullScreen && settings.pageFrameInFullScreen === "hide");
  const look = ["window", tint.window && "tinted", !framed && "frameless", sidebarHidden && "no-sidebar", IS_MAC && !model.fullScreen && "overlay-title-bar"].filter(Boolean).join(" ");
  const frame = { "--frame": `${settings.pageFrameWidth}px`, "--page-corners": `${settings.pageCorners}px` } as CSSProperties;

  return (
    <div className={look} style={{ ...tint.window, ...frame }}>
      <ThemeBlend over="window" />
      <Sidebar />
      <main className="page" style={tint.page}>
        <ThemeBlend over="page" />
        <header className="page-header" {...DRAG_REGION}>
          {sidebarHidden && (
            <button className="button small" title={`Show the sidebar (${MOD}S)`} onClick={model.toggleSidebar}>
              Sidebar
            </button>
          )}
          {!home && (project ? <ProjectTitle project={project} /> : <h1>{current?.name}</h1>)}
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
        {error && !(model.projectDraft && !sidebarHidden) && (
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
      {presentation?.kind === "themeEditor" && <ThemeEditor draft={presentation.draft} />}
      {presentation?.kind === "projectList" && <ProjectList />}
      {presentation?.kind === "manageProjects" && <ManageProjectsDialog />}
      {presentation?.kind === "module" && <ModuleDialog module={presentation.module} />}
      {presentation?.kind === "settings" && <SettingsDialog pane={presentation.pane} reveal={presentation.reveal} />}
      {presentation?.kind === "connectors" && <ConnectorsDialog id={presentation.id} />}
      {presentation?.kind === "connectorQuestion" && <ConnectorQuestionDialog key={presentation.id} id={presentation.id} />}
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
      {presentation?.kind === "commit" && <CommitDialog commit={presentation.commit} />}
      {presentation?.kind === "shortcuts" && <ShortcutsDialog />}
      {presentation?.kind === "projectIcon" && <ProjectIconDialog projectId={presentation.projectId} />}
      {presentation?.kind === "projectMenu" && <ProjectContextMenu projectId={presentation.projectId} x={presentation.x} y={presentation.y} />}
      {presentation?.kind === "message" && <MessageDialog title={presentation.title} message={presentation.message} />}
    </div>
  );
}

/**
 * Window-wide shortcuts: the command table's keys (`commands.ts`, the same as the menu bar's), then
 * Esc. A shortcut that types (plain keys) never fires inside a text field; ⌘/Ctrl shortcuts do, as
 * menu shortcuts would.
 */
function shortcuts(event: KeyboardEvent) {
  const model = useModel.getState();
  const typing = (event.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true], .cm-editor");
  if (commandKey(event, Boolean(typing))) return;
  // In the work item's panel Esc closes it from a field too; what was typed is saved.
  const inPanel = (event.target as HTMLElement | null)?.closest(".panel");
  if (event.key === "Escape" && !event.defaultPrevented && (!typing || inPanel)) {
    if (model.presentation) model.present(null);
    else if (model.projectDraft) model.cancelNewProject();
    else if (model.selectedId) model.select(null);
  }
}

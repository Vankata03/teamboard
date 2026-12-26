import { CSSProperties, useEffect, useRef } from "react";
import { Board, laneMenuItems } from "./board/Board";
import { DisplayMenu, FilterMenu } from "./components/BoardControls";
import { NewTaskSheet } from "./components/NewTaskSheet";
import { CommitDialog } from "./components/CommitDialog";
import { ProjectTitle } from "./components/ProjectTitle";
import { ProjectContextMenu, projectMenuItems } from "./components/ProjectMenu";
import { ManageProjectsDialog } from "./components/ManageProjectsDialog";
import { ProjectList } from "./components/ProjectList";
import { FirstInviteDialog, MembersDialog } from "./components/MembersDialog";
import { ModuleDialog, ProjectIconDialog, ProjectSettingsDialog } from "./components/ProjectDialogs";
import { ConnectorQuestionDialog, ConnectorsDialog } from "./components/ConnectorsDialog";
import { LeaveServerDialog, LoadingWorkspace, RefusedDialog, SyncDialog, SyncStatus } from "./components/SyncStatus";
import { SettingsDialog } from "./components/SettingsDialog";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { Sidebar, ThemeBlend } from "./components/Sidebar";
import { TaskMenu } from "./components/TaskMenu";
import { SwimlaneMove, Task } from "./backend/types";
import { filtering, storeIndex, visibleTasks } from "./display";
import { LabelsView } from "./views/LabelsView";
import { ModulesView } from "./views/ModulesView";
import { HomeView } from "./views/HomeView";
import { OverviewView } from "./views/OverviewView";
import { ConfirmDialog, ImportChoiceDialog, MessageDialog, PromptDialog } from "./components/Dialogs";
import { ContextMenu, Menu } from "./components/Menu";
import { SearchPalette } from "./components/SearchPalette";
import { pageOf, projectOfPage, usePager } from "./pager";
import { DRAG_REGION, followFullScreen, OVERLAY_TITLE_BAR } from "./window";
import { commandKey, connectMenu, withShortcut } from "./commands";
import { ArchivedView } from "./views/ArchivedView";
import { desktop, server, TABS, useModel } from "./model";
import { startSession } from "./session";
import { Entrance, NoWorkspace } from "./setup/Entrance";
import { LaunchFailure } from "./setup/LaunchFailure";
import { Setup } from "./setup/Setup";
import { ShareWorkspace } from "./setup/ShareWorkspace";
import { Notices } from "./components/Notices";
import { TaskPanel } from "./TaskPanel";
import { hasUnsavedText } from "./unsaved";
import { ThemeEditor } from "./components/ThemeEditor";
import { useWindowTint } from "./theme";
import { ListView } from "./views/ListView";

/** The app, or what comes before it in a browser: signing in, and the first account. */
export default function App() {
  const gate = useModel((state) => state.gate);
  const waiting = useModel((state) => Boolean(state.workspaces?.current));

  useEffect(() => {
    const endSession = startSession();
    const timer = window.setInterval(() => useModel.getState().poll(), 1000);
    window.addEventListener("keydown", shortcuts);
    const disconnectMenu = connectMenu();
    const unfollow = followFullScreen();
    return () => {
      endSession();
      unfollow();
      disconnectMenu();
      window.clearInterval(timer);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);
  // Hourly, so a window left open for days still backs up daily.
  useEffect(() => {
    if (!desktop) return;
    const backups = window.setInterval(() => {
      const state = useModel.getState();
      if (state.settings.automaticBackups && state.workspaces?.current) state.backupIfDue();
    }, 3_600_000);
    return () => window.clearInterval(backups);
  }, []);

  // A page whose session ended keeps its place here, and with it what is being typed in it, behind
  // the form.
  return (
    <>
      {gate && <Entrance gate={gate} />}
      <div className={`app${gate ? " behind-entrance" : ""}`} inert={gate !== null}>
        {(!gate || waiting) && <Main />}
        <Notices />
      </div>
    </>
  );
}

function Main() {
  const model = useModel();
  const { workspaces, projects, projectId, lanes, tasks, labels, modules, blocked, display, filters, view, home, selectedId, presentation, error, sidebarHidden, settings } = model;
  // The page the sidebar rests on: a slide blends its theme into the next one's, then hands over.
  const anchor = usePager((state) => state.anchor);
  const leavingDraft = usePager((state) => state.leavingDraft);

  const tint = useWindowTint(projectOfPage(anchor ?? pageOf(model), model, leavingDraft), settings.themeTint, settings.appearance);

  /** The items open in the panel and in the sheet as last seen: typing in them outlives them. */
  const seen = useRef<{ panel?: Task; kept?: boolean; sheet?: Task }>({});

  if (!workspaces) return error && desktop ? <LaunchFailure failure={null} /> : <div className="window" />;
  // An invite link opened from outside comes first: its form starts anew with each one.
  const adding = <Setup key={model.teamLink} cancellable={workspaces.workspaces.length > 0} way={presentation?.kind === "addWorkspace" ? presentation.way : undefined} />;
  if (workspaces.failure) return model.teamLink ? adding : <LaunchFailure failure={workspaces.failure} />;
  if (!workspaces.current) return server ? <NoWorkspace /> : adding;
  if (presentation?.kind === "addWorkspace") return adding;
  if (presentation?.kind === "shareWorkspace") return <ShareWorkspace />;

  const project = home ? undefined : projects.find((p) => p.id === projectId);
  const found = tasks.find((task) => task.id === selectedId);
  if (found) seen.current = { ...seen.current, panel: found, kept: false };
  const last = !found && selectedId !== null && seen.current.panel?.id === selectedId ? seen.current.panel : undefined;
  // Once kept it stays until the user closes it, saved or not.
  if (last && hasUnsavedText(last.id)) seen.current.kept = true;
  const lost = seen.current.kept ? last : undefined;
  const selected = found ?? lost;
  const sheetId = presentation?.kind === "editTask" ? presentation.taskId : null;
  const inSheet = tasks.find((task) => task.id === sheetId);
  if (inSheet) seen.current.sheet = inSheet;
  const sheet = inSheet ?? (seen.current.sheet?.id === sheetId ? seen.current.sheet : undefined);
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
  const look = ["window", tint.window && "tinted", !framed && "frameless", sidebarHidden && "no-sidebar", OVERLAY_TITLE_BAR && !model.fullScreen && "overlay-title-bar"].filter(Boolean).join(" ");
  const frame = { "--frame": `${settings.pageFrameWidth}px`, "--page-corners": `${settings.pageCorners}px` } as CSSProperties;

  return (
    <div className={look} style={{ ...tint.window, ...frame }}>
      <ThemeBlend over="window" />
      <Sidebar />
      <main className="page" style={tint.page}>
        <ThemeBlend over="page" />
        <header className="page-header" {...DRAG_REGION}>
          {sidebarHidden && (
            <button className="button small" title={withShortcut("Show the sidebar", "sidebar")} onClick={model.toggleSidebar}>
              Sidebar
            </button>
          )}
          {sidebarHidden && <SyncStatus />}
          {!home && (project ? <ProjectTitle project={project} /> : <h1>{current?.name}</h1>)}
          {project && (
            <div className="toolbar">
              <div className="tabs" role="tablist">
                {TABS.map((each) => (
                  <button
                    key={each.view}
                    role="tab"
                    aria-selected={view === each.view}
                    className={`tab${view === each.view ? " current" : ""}`}
                    title={withShortcut(each.label, `tab-${each.view}`)}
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
              {model.may("edit") && (
                <button className="button" onClick={() => model.createTask()} title={withShortcut("New work item", "new-task")}>
                  New work item
                </button>
              )}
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
        {!home && !project && model.team?.phase === "loading" && <LoadingWorkspace team={model.team} name={current?.name ?? ""} />}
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
      {selected && project && <TaskPanel key={selected.id} task={selected} projectKey={project.key} gone={selected === lost} />}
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
      {sheet && <NewTaskSheet key={sheet.id} task={sheet} />}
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
      {presentation?.kind === "members" && <MembersDialog />}
      {presentation?.kind === "firstInvite" && <FirstInviteDialog />}
      {presentation?.kind === "sync" && <SyncDialog />}
      {presentation?.kind === "refused" && <RefusedDialog />}
      {presentation?.kind === "leaveServer" && <LeaveServerDialog />}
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
  if (model.gate) return;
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

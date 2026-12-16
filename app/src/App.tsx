import { useEffect } from "react";
import { Board } from "./board/Board";
import { ConfirmDialog, PromptDialog } from "./components/Dialogs";
import { Menu } from "./components/Menu";
import { SearchPalette } from "./components/SearchPalette";
import { isMod, MOD } from "./platform";
import { ArchivedView } from "./views/ArchivedView";
import { useModel } from "./model";
import { Setup } from "./setup/Setup";
import { TaskPanel } from "./TaskPanel";
import { ListView } from "./views/ListView";

export default function App() {
  const model = useModel();
  const { workspaces, projects, projectId, lanes, tasks, view, selectedId, presentation, error } = model;

  useEffect(() => {
    useModel.getState().start();
    const timer = window.setInterval(() => useModel.getState().poll(), 1000);
    window.addEventListener("keydown", shortcuts);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);

  if (!workspaces) return <div className="window" />;
  if (!workspaces.current) return <Setup />;
  if (presentation?.kind === "addWorkspace") return <Setup onCancel={() => model.present(null)} />;

  const project = projects.find((p) => p.id === projectId);
  const selected = tasks.find((task) => task.id === selectedId);
  const current = workspaces.workspaces.find((w) => w.id === workspaces.current);

  return (
    <div className="window">
      <nav className="sidebar" aria-label="Projects">
        <WorkspaceSwitcher />
        <div className="sidebar-title">
          Projects
          <button className="button icon small" title="New project" aria-label="New project" onClick={model.newProject}>
            +
          </button>
        </div>
        {projects.map((p) => (
          <button key={p.id} className={`sidebar-row${p.id === projectId ? " current" : ""}`} onClick={() => model.openProject(p.id)}>
            <span className="sidebar-key">{p.key}</span>
            {p.name}
          </button>
        ))}
        {projects.length === 0 && <div className="empty">No projects in {current?.name ?? "this workspace"} yet.</div>}
      </nav>
      <main className="page">
        <header className="page-header">
          <h1>{project?.name ?? current?.name}</h1>
          {project && (
            <div className="toolbar">
              <div className="tabs" role="tablist">
                {(["board", "list"] as const).map((each) => (
                  <button key={each} role="tab" aria-selected={view === each} className={`tab${view === each ? " current" : ""}`} onClick={() => model.setView(each)}>
                    {each === "board" ? "Board" : "List"}
                  </button>
                ))}
              </div>
              <button className="button" onClick={model.createTask} title={`New work item (${MOD}N)`}>
                New work item
              </button>
              <Menu
                label="⋯"
                title="Project actions"
                items={[
                  { label: "Search and commands…", run: () => model.present({ kind: "search" }) },
                  null,
                  { label: "New lane…", run: model.newLane },
                  { label: "Archived work items", checked: view === "archived", run: () => model.setView(view === "archived" ? "board" : "archived") },
                  null,
                  { label: "Rename project…", run: model.renameProject },
                  { label: "Archive project…", destructive: true, run: model.archiveProject },
                ]}
              />
            </div>
          )}
        </header>
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {project &&
          (view === "board" ? (
            <Board project={project} lanes={lanes} tasks={tasks} selectedId={selectedId ?? undefined} onSelect={(task) => model.select(task.id)} onMove={model.moveTask} />
          ) : view === "archived" ? (
            <ArchivedView project={project} />
          ) : (
            <ListView project={project} lanes={lanes} tasks={tasks} selectedId={selectedId} onSelect={(task) => model.select(task.id)} />
          ))}
      </main>
      {selected && project && <TaskPanel key={selected.id} task={selected} projectKey={project.key} />}
      {presentation?.kind === "search" && <SearchPalette />}
      {presentation?.kind === "prompt" && <PromptDialog key={presentation.title} prompt={presentation} />}
      {presentation?.kind === "confirm" && <ConfirmDialog confirm={presentation} />}
    </div>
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
  if (isMod(event) && !event.shiftKey && !event.altKey) {
    const key = event.key.toLowerCase();
    if (key === "k") model.present(model.presentation?.kind === "search" ? null : { kind: "search" });
    else if (key === "n" && model.workspaces?.current && model.projectId) model.createTask();
    else if (key === "1") model.setView("board");
    else if (key === "2") model.setView("list");
    else return;
    event.preventDefault();
  } else if (event.key === "Escape" && !typing) {
    if (model.presentation) model.present(null);
    else if (model.selectedId) model.select(null);
  }
}

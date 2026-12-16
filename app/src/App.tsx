import { useEffect } from "react";
import { Board } from "./board/Board";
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
    return () => window.clearInterval(timer);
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
        <div className="sidebar-title">Projects</div>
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
              <button className="button" onClick={model.createTask}>
                New work item
              </button>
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
          ) : (
            <ListView project={project} lanes={lanes} tasks={tasks} selectedId={selectedId} onSelect={(task) => model.select(task.id)} />
          ))}
      </main>
      {selected && project && <TaskPanel key={selected.id} task={selected} projectKey={project.key} />}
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

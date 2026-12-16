import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Backend, TauriBackend } from "./backend/backend";
import { Lane, Project, Task } from "./backend/types";
import { Board } from "./board/Board";
import { MarkdownEditor } from "./editor/MarkdownEditor";

// Phase 1 prototype (docs/architecture/PLAN.md): projects, the board with dragging, and the task
// panel with the Markdown notes editor, on the local store. This is the ADR 0001 check, not the
// final layout.

const backend: Backend = new TauriBackend();

export default function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState<string>();
  const [lanes, setLanes] = useState<Lane[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();

  const attempt = useCallback(async <T,>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
      setError(undefined);
      return await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, []);

  useEffect(() => {
    attempt(async () => {
      const list = await backend.projects();
      setProjects(list);
      setProjectId((current) => current ?? list[0]?.id);
    });
  }, [attempt]);

  const reload = useCallback(
    (id: string) =>
      attempt(async () => {
        const [laneList, taskList] = await Promise.all([backend.lanes(id), backend.tasks(id)]);
        setLanes([...laneList].sort((a, b) => a.sort_order - b.sort_order));
        setTasks(taskList);
      }),
    [attempt],
  );

  useEffect(() => {
    if (projectId) reload(projectId);
  }, [projectId, reload]);

  const project = projects.find((p) => p.id === projectId);
  const selected = tasks.find((task) => task.id === selectedId);

  const replace = (task: Task) => setTasks((list) => list.map((other) => (other.id === task.id ? task : other)));

  const move = (taskId: string, laneId: string, index: number) =>
    attempt(async () => {
      // The board already shows the drop; the store's answer, then a reload, settle the order.
      replace({ ...tasks.find((task) => task.id === taskId)!, lane_id: laneId });
      await backend.moveTask(taskId, laneId, index);
      await reload(projectId!);
    });

  const addTask = () =>
    attempt(async () => {
      const lane = lanes.find((l) => l.status === "todo") ?? lanes[0];
      if (!lane) return;
      const task = await backend.createTask(lane.id, "New work item", true);
      await reload(projectId!);
      setSelectedId(task.id);
    });

  return (
    <div className="window">
      <nav className="sidebar">
        <div className="sidebar-title">Projects</div>
        {projects.map((p) => (
          <button key={p.id} className={`sidebar-row${p.id === projectId ? " current" : ""}`} onClick={() => setProjectId(p.id)}>
            <span className="sidebar-key">{p.key}</span>
            {p.name}
          </button>
        ))}
        {projects.length === 0 && <div className="empty">No projects. Import one with the openboard command.</div>}
      </nav>
      <main className="page">
        <header className="page-header">
          <h1>{project?.name ?? "OpenBoard"}</h1>
          {project && (
            <button className="button" onClick={addTask}>
              New work item
            </button>
          )}
        </header>
        {error && <div className="error" role="alert">{error}</div>}
        {project && (
          <Board project={project} lanes={lanes} tasks={tasks} selectedId={selectedId} onSelect={(task) => setSelectedId(task.id)} onMove={move} />
        )}
      </main>
      {selected && project && (
        <TaskPanel key={selected.id} task={selected} projectKey={project.key} onSaved={replace} onClose={() => setSelectedId(undefined)} attempt={attempt} />
      )}
    </div>
  );
}

interface PanelProps {
  task: Task;
  projectKey: string;
  onSaved(task: Task): void;
  onClose(): void;
  attempt<T>(work: () => Promise<T>): Promise<T | undefined>;
}

/** Title and notes save after a 2 s pause or on leaving the field, as in the Mac app. */
function TaskPanel({ task, projectKey, onSaved, onClose, attempt }: PanelProps) {
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const timer = useRef<number>(undefined);
  const latest = useRef({ title, notes });
  latest.current = { title, notes };

  const save = useCallback(() => {
    window.clearTimeout(timer.current);
    const { title, notes } = latest.current;
    if (title === task.title && notes === task.notes) return;
    attempt(async () => onSaved(await backend.updateTask({ ...task, title: title.trim() || task.title, notes })));
  }, [attempt, onSaved, task]);

  const later = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(save, 2000);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const id = useMemo(() => `${projectKey}-${task.number}`, [projectKey, task.number]);

  return (
    <aside className="panel">
      <header className="panel-header">
        <span className="card-id">{id}</span>
        <button className="button" onClick={() => (save(), onClose())} aria-label="Close">
          Close
        </button>
      </header>
      <input
        className="panel-title"
        value={title}
        onChange={(event) => (setTitle(event.target.value), later())}
        onBlur={save}
        onKeyDown={(event) => event.key === "Enter" && save()}
      />
      <MarkdownEditor value={notes} placeholder="Notes" onChange={(text) => (setNotes(text), later())} onBlur={save} />
    </aside>
  );
}

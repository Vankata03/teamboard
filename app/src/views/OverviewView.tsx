import { Project, TaskStatus } from "../backend/types";
import { ProgressBar, TaskListCard, dayFromToday, percent } from "../components/TaskRows";
import { NO_FILTERS, today } from "../display";
import { useModel } from "../model";

const STATUSES: { status: TaskStatus; label: string }[] = [
  { status: "done", label: "Done" },
  { status: "doing", label: "In Progress" },
  { status: "todo", label: "To Do" },
  { status: "backlog", label: "Backlog" },
];

/** The project in numbers: open, in progress, overdue, done; what's due soon and just finished; labels and modules. */
export function OverviewView({ project }: { project: Project }) {
  const { tasks, labels, modules, projects, setFilters, setView, present, may } = useModel();
  const open = tasks.filter((task) => task.status !== "done");
  const overdue = open.filter((task) => task.due_date && task.due_date < today());
  const soon = open.filter((task) => task.due_date && task.due_date <= dayFromToday(7)).sort((a, b) => (a.due_date ?? "").localeCompare(b.due_date ?? ""));
  const finished = tasks.filter((task) => task.status === "done").sort((a, b) => (b.completed_at ?? 0) - (a.completed_at ?? 0));
  const done = tasks.length - open.length;
  const count = (status: TaskStatus) => tasks.filter((task) => task.status === status).length;
  const showOnBoard = (filters: typeof NO_FILTERS) => {
    setFilters(filters);
    setView("board");
  };

  return (
    <div className="home overview">
      <header>
        <p className="home-date">{project.notes || "No description yet."}</p>
        {may("edit") && (
          <button className="button small" onClick={() => present({ kind: "projectSettings" })}>
            Edit project…
          </button>
        )}
      </header>
      <div className="stat-row">
        <Stat label="Open" value={open.length} />
        <Stat label="In progress" value={count("doing")} tone="doing" />
        <Stat label="Overdue" value={overdue.length} tone="overdue" />
        <Stat label="Done" value={done} tone="done" />
      </div>
      <section className="summary-card" aria-label="Progress">
        <h3>Progress</h3>
        <div className="status-bar">
          {STATUSES.map(({ status }) => (count(status) ? <div key={status} className={`status-${status}`} style={{ flex: count(status) }} /> : null))}
        </div>
        <div className="status-legend">
          {STATUSES.map(({ status, label }) => (
            <span key={status}>
              <span className={`state state-${status}`} /> {label} {count(status)}
            </span>
          ))}
          <strong>{percent(done, tasks.length)} done</strong>
        </div>
      </section>
      <div className="summary-columns">
        <TaskListCard title="Due soon" tasks={soon.slice(0, 8)} empty="Nothing due in the next 7 days." projects={projects} />
        <TaskListCard title="Recently completed" tasks={finished.slice(0, 8)} empty="Nothing finished yet." projects={projects} />
      </div>
      <div className="summary-columns">
        <section className="summary-card" aria-label="Labels">
          <h3>Labels</h3>
          {labels.map((label) => {
            const own = tasks.filter((task) => task.label_ids.includes(label.id));
            const finishedHere = own.filter((task) => task.status === "done").length;
            return (
              <button key={label.id} className="summary-progress" onClick={() => showOnBoard({ ...NO_FILTERS, labels: [label.id] })}>
                <span className="summary-progress-head">
                  <span className={`swatch color-${label.color}`} />
                  {label.name}
                  <span className="lane-count">
                    {finishedHere}/{own.length}
                  </span>
                </span>
                <ProgressBar done={finishedHere} total={own.length} />
              </button>
            );
          })}
          {labels.length === 0 && <div className="empty">No labels yet.</div>}
        </section>
        <section className="summary-card" aria-label="Modules">
          <h3>Modules</h3>
          {modules.map((module) => {
            const own = tasks.filter((task) => task.module_id === module.id);
            const finishedHere = own.filter((task) => task.status === "done").length;
            return (
              <button key={module.id} className="summary-progress" onClick={() => showOnBoard({ ...NO_FILTERS, module: module.id })}>
                <span className="summary-progress-head">
                  {module.name}
                  <span className="lane-count">
                    {finishedHere}/{own.length}
                  </span>
                </span>
                <ProgressBar done={finishedHere} total={own.length} />
              </button>
            );
          })}
          {modules.length === 0 && <div className="empty">No modules yet.</div>}
        </section>
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: string }) {
  return (
    <div className={`stat${tone ? ` stat-${tone}` : ""}`}>
      <span className="stat-value">{value}</span>
      <span className="stat-label">{label}</span>
    </div>
  );
}

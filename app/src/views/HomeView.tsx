import { ProgressBar, TaskListCard, dayFromToday, percent } from "../components/TaskRows";
import { today } from "../display";
import { useModel } from "../model";

/** Every project at a glance: what's overdue, due this week, and in progress, and each project's progress. */
export function HomeView() {
  const { everything, projects, openProject, newProject, present, may } = useModel();
  const open = everything.filter((task) => task.status !== "done");
  const byDue = (a: { due_date: string | null }, b: { due_date: string | null }) => (a.due_date ?? "").localeCompare(b.due_date ?? "");
  const overdue = open.filter((task) => task.due_date && task.due_date < today()).sort(byDue);
  const week = open.filter((task) => task.due_date && task.due_date >= today() && task.due_date <= dayFromToday(7)).sort(byDue);
  const doing = open.filter((task) => task.status === "doing");
  const hour = new Date().getHours();
  const greeting = hour >= 5 && hour < 12 ? "Good morning" : hour >= 12 && hour < 18 ? "Good afternoon" : "Good evening";

  if (projects.length === 0) {
    return (
      <div className="home empty-home">
        <h1>No projects yet</h1>
        {may("arrangeProjects") ? (
          <>
            <p>Create a project to start planning{may("transferAll") && ", or import data from Settings"}.</p>
            <button className="button prominent" onClick={newProject}>
              New project
            </button>
          </>
        ) : (
          <p>Projects you can see show here once somebody adds them.</p>
        )}
      </div>
    );
  }
  return (
    <div className="home">
      <header>
        <h1>{greeting}</h1>
        <p className="home-date">{new Date().toLocaleDateString(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" })}</p>
      </header>
      <div className="summary-columns">
        <TaskListCard title="Overdue" tasks={overdue.slice(0, 8)} empty="Nothing overdue." projects={projects} />
        <TaskListCard title="Due this week" tasks={week.slice(0, 8)} empty="Nothing due this week." projects={projects} />
      </div>
      <TaskListCard title="In progress" tasks={doing.slice(0, 10)} empty="Nothing in progress." projects={projects} />
      <section className="summary-card" aria-label="Projects">
        <h3>Projects</h3>
        <div className="module-grid">
          {projects.map((project) => {
            const own = everything.filter((task) => task.project_id === project.id);
            const done = own.filter((task) => task.status === "done").length;
            return (
              <button
                key={project.id}
                className="project-tile"
                onClick={() => openProject(project.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  present({ kind: "projectMenu", projectId: project.id, x: event.clientX, y: event.clientY });
                }}
              >
                <span className="project-tile-head">
                  <span className="project-tile-name">{project.name}</span>
                  <span className="sidebar-key">{project.key}</span>
                </span>
                <ProgressBar done={done} total={own.length} />
                <span className="project-tile-foot">
                  <span>{own.length - done} open</span>
                  <span>{percent(done, own.length)}</span>
                </span>
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}

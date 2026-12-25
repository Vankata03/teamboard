import { useEffect, useRef, useState } from "react";
import { backend, useModel } from "../model";
import { ProjectIcon } from "./IconPicker";

/**
 * Every project in one list over the sidebar's bottom bar (its list button, or View › All Projects),
 * so many projects don't mean stepping through each one. Type to filter, Up and Down to move, Enter
 * or a click to open, Escape to close.
 */
export function ProjectList() {
  const { projects, projectId, home, openProject, newProject, present, may } = useModel();
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState(projectId);
  /** Open work items per project, read once when the list opens. */
  const [open, setOpen] = useState<Record<string, number>>({});
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => present(null);

  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = projects.filter((project) => words.every((word) => `${project.name} ${project.key}`.toLowerCase().includes(word)));
  const active = Math.max(0, shown.findIndex((project) => project.id === picked));

  useEffect(() => {
    let current = true;
    for (const project of useModel.getState().projects) {
      backend.tasks(project.id).then(
        (tasks) => current && setOpen((counts) => ({ ...counts, [project.id]: tasks.filter((task) => task.status !== "done").length })),
        () => undefined,
      );
    }
    const outside = (event: MouseEvent) => {
      if (!root.current?.contains(event.target as Node)) useModel.getState().present(null);
    };
    document.addEventListener("mousedown", outside);
    return () => {
      current = false;
      document.removeEventListener("mousedown", outside);
    };
  }, []);
  useEffect(() => {
    list.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [active, filter]);

  const go = (id: string) => {
    close();
    openProject(id);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") setPicked(shown[Math.min(active + 1, shown.length - 1)]?.id ?? null);
    else if (event.key === "ArrowUp") setPicked(shown[Math.max(active - 1, 0)]?.id ?? null);
    else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      if (shown[active]) go(shown[active].id);
    } else return;
    event.preventDefault();
  };

  return (
    <div
      ref={root}
      className="project-list"
      role="dialog"
      aria-label="All projects"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        close();
      }}
    >
      <input
        type="search"
        autoFocus
        placeholder="Find a project"
        aria-label="Find a project"
        role="combobox"
        aria-expanded="true"
        aria-controls="project-list-results"
        aria-activedescendant={shown[active] && `project-list-${shown[active].id}`}
        spellCheck={false}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div ref={list} id="project-list-results" className="project-list-rows" role="listbox" aria-label="Projects">
        {shown.map((project, index) => (
          <div
            key={project.id}
            id={`project-list-${project.id}`}
            role="option"
            aria-selected={index === active}
            className={`project-list-row${index === active ? " active" : ""}${!home && project.id === projectId ? " open" : ""}`}
            onMouseMove={() => project.id !== picked && setPicked(project.id)}
            onClick={() => go(project.id)}
            onContextMenu={(event) => {
              event.preventDefault();
              present({ kind: "projectMenu", projectId: project.id, x: event.clientX, y: event.clientY });
            }}
          >
            <span className={`project-mark color-${project.color}`}>
              <ProjectIcon icon={project.icon} />
            </span>
            <span className="project-list-name">{project.name}</span>
            {open[project.id] > 0 && (
              <span className="project-list-count" title={`${open[project.id]} open work item${open[project.id] === 1 ? "" : "s"}`}>
                {open[project.id]}
              </span>
            )}
            <span className="sidebar-key trailing">{project.key}</span>
          </div>
        ))}
        {shown.length === 0 && <div className="empty">No projects match “{filter.trim()}”.</div>}
      </div>
      <div className="project-list-foot">
        <button className="button small" onClick={() => present({ kind: "manageProjects" })}>
          Manage projects…
        </button>
        {may("arrangeProjects") && (
          <button className="button small" onClick={newProject}>
            New project
          </button>
        )}
      </div>
    </div>
  );
}

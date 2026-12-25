import { useEffect, useRef } from "react";
import { Project } from "../backend/types";
import { commandShortcut } from "../commands";
import { useModel } from "../model";
import { ProjectIcon } from "./IconPicker";
import { Reorder, useReorderItem } from "./Reorder";

/** Up to this many dots show; more scroll. */
const SHOWN = 4;
const STEP = 28;

const withKeys = (text: string, command: string) => {
  const keys = commandShortcut(command);
  return keys ? `${text} (${keys})` : text;
};

/**
 * The bar at the foot of the sidebar, as the Mac app's `SpaceBar`: all projects in a list, the
 * projects as dots to click or drag into order, and New Project.
 */
export function ProjectBar({ onDragging }: { onDragging(dragging: boolean): void }) {
  const { projects, projectId, home, projectDraft, presentation, toggleProjectList, newProject, moveProjectTo } = useModel();
  const dots = useRef<HTMLDivElement>(null);
  const current = home || projectDraft ? -1 : projects.findIndex((project) => project.id === projectId);

  // The open project's dot stays in sight, second from the left where it can be.
  useEffect(() => {
    if (current < 0) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    dots.current?.scrollTo({ left: Math.max(0, current - 1) * STEP, behavior: still ? "auto" : "smooth" });
  }, [current, projects.length]);

  return (
    <div className="project-bar">
      <button
        className="project-bar-button"
        aria-label="All projects"
        aria-haspopup="dialog"
        aria-expanded={presentation?.kind === "projectList"}
        title={withKeys("All projects", "all-projects")}
        disabled={projects.length === 0}
        // Kept from the open list, which closes on a press outside it and would open again here.
        onMouseDown={(event) => event.stopPropagation()}
        onClick={toggleProjectList}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2 4h.01M2 8h.01M2 12h.01M5.5 4H14M5.5 8H14M5.5 12H14" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      </button>
      <div
        ref={dots}
        className="project-dots"
        role="group"
        aria-label="Switch project"
        style={{ maxWidth: SHOWN * STEP }}
        onWheel={(event) => {
          if (event.deltaY && !event.shiftKey) event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        <Reorder across ids={projects.map((project) => project.id)} onDragging={onDragging} onMove={(id, over) => moveProjectTo(id, projects.findIndex((project) => project.id === over))}>
          {projects.map((project, index) => (
            <Dot key={project.id} project={project} current={index === current} hint={index < 9 ? withKeys(project.name, `go-project-${index + 1}`) : project.name} />
          ))}
        </Reorder>
      </div>
      <button className="project-bar-button" aria-label="New project" title={withKeys("New project", "new-project")} onClick={newProject}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      </button>
    </div>
  );
}

/** A dot; the open project, and the one under the pointer or a drag, shows its icon instead. */
function Dot({ project, current, hint }: { project: Project; current: boolean; hint: string }) {
  const openProject = useModel((state) => state.openProject);
  const present = useModel((state) => state.present);
  const item = useReorderItem(project.id, true);
  return (
    <button
      ref={item.ref}
      style={item.style}
      className={`project-dot color-${project.color}${current ? " current" : ""}${item.dragging || item.over ? " lit" : ""}`}
      aria-label={project.name}
      aria-current={current ? "page" : undefined}
      title={hint}
      onClick={() => openProject(project.id)}
      onContextMenu={(event) => {
        event.preventDefault();
        present({ kind: "projectMenu", projectId: project.id, x: event.clientX, y: event.clientY });
      }}
      {...item.handle}
    >
      <span className="project-dot-mark" />
      <span className="project-dot-icon project-mark">
        <ProjectIcon icon={project.icon} />
      </span>
    </button>
  );
}

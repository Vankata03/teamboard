import { useEffect, useState } from "react";
import { Project } from "../backend/types";
import { backend, useModel } from "../model";
import { Modal } from "./Dialogs";
import { Reorder, useReorderItem } from "./Reorder";

/** Every project, archived ones included: drag or ↑↓ to reorder, open, archive, restore, or delete for good. */
export function ManageProjectsDialog() {
  const { version, projects, moveProjectTo, present, may } = useModel();
  const [all, setAll] = useState<Project[]>([]);
  useEffect(() => {
    backend.projects(true).then(setAll, () => undefined);
  }, [version, projects]);
  const archived = all.filter((project) => project.archived);
  return (
    <Modal title="Projects">
      <ul className="manage-list">
        <Reorder ids={projects.map((project) => project.id)} onMove={(id, over) => moveProjectTo(id, projects.findIndex((project) => project.id === over))}>
          {projects.map((project, index) => (
            <ActiveRow key={project.id} project={project} first={index === 0} last={index === projects.length - 1} />
          ))}
        </Reorder>
        {archived.map((project) => (
          <ArchivedRow key={project.id} project={project} />
        ))}
      </ul>
      {projects.length > 1 && may("arrangeProjects") && <p className="settings-path">Drag projects to change their order in the sidebar.</p>}
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

function ActiveRow({ project, first, last }: { project: Project; first: boolean; last: boolean }) {
  const { openProject, moveProject, archiveProject, deleteProject, present, may } = useModel();
  const arrange = may("arrangeProjects");
  const item = useReorderItem(project.id, { disabled: !arrange });
  return (
    <li ref={item.ref} style={item.style} className={`manage-row${arrange ? " draggable" : ""}${item.dragging ? " dragging" : ""}`} {...item.handle}>
      {arrange && (
        <span className="drag-grip" aria-hidden="true">
          ⠿
        </span>
      )}
      <span className="sidebar-key">{project.key}</span>
      <span className="manage-name">{project.name}</span>
      {arrange && (
        <>
          <button className="button small icon" aria-label={`Move ${project.name} up`} title="Move up" disabled={first} onClick={() => moveProject(project.id, -1)}>
            ↑
          </button>
          <button className="button small icon" aria-label={`Move ${project.name} down`} title="Move down" disabled={last} onClick={() => moveProject(project.id, 1)}>
            ↓
          </button>
        </>
      )}
      <button
        className="button small"
        onClick={() => {
          openProject(project.id);
          present(null);
        }}
      >
        Open
      </button>
      {may("edit", project.id) && (
        <button className="button small" onClick={() => archiveProject(project)}>
          Archive…
        </button>
      )}
      {may("deleteProject") && (
        <button className="button small destructive" onClick={() => deleteProject(project)}>
          Delete…
        </button>
      )}
    </li>
  );
}

function ArchivedRow({ project }: { project: Project }) {
  const { restoreProject, deleteProject, may } = useModel();
  return (
    <li className="manage-row">
      <span className="drag-grip" aria-hidden="true" />
      <span className="sidebar-key">{project.key}</span>
      <span className="manage-name">{project.name}</span>
      {may("edit", project.id) && (
        <button className="button small" onClick={() => restoreProject(project.id)}>
          Restore
        </button>
      )}
      {may("deleteProject") && (
        <button className="button small destructive" onClick={() => deleteProject(project)}>
          Delete…
        </button>
      )}
    </li>
  );
}

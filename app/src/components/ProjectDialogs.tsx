import { useEffect, useState } from "react";
import { Module } from "../backend/types";
import { backend, useModel } from "../model";
import { Modal } from "./Dialogs";

/** Name, key, notes and the linked Git working tree of the open project, saved together. */
export function ProjectSettingsDialog() {
  const { projects, projectId, saveProjectSettings, present, error } = useModel();
  const project = projects.find((p) => p.id === projectId);
  const [name, setName] = useState(project?.name ?? "");
  const [key, setKey] = useState(project?.key ?? "");
  const [notes, setNotes] = useState(project?.notes ?? "");
  const [repository, setRepository] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (project) backend.projectRepository(project.id).then((path) => setRepository(path ?? ""), () => undefined);
  }, [project?.id]);

  if (!project) return null;
  const save = async () => {
    setBusy(true);
    const saved = await saveProjectSettings({ ...project, name, key, notes }, repository.trim() || null);
    setBusy(false);
    if (saved) present(null);
  };
  return (
    <Modal title="Project settings">
      <label className="field">
        <span>Name</span>
        <input value={name} autoFocus onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="field">
        <span>Key</span>
        <input value={key} maxLength={5} onChange={(event) => setKey(event.target.value.toUpperCase())} />
        <small>
          Work items show as {key || "KEY"}-1.
        </small>
      </label>
      <label className="field">
        <span>Notes</span>
        <textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </label>
      <label className="field">
        <span>Git repository</span>
        <input value={repository} placeholder="C:\path\to\working\tree" onChange={(event) => setRepository(event.target.value)} />
        <small>A local working tree, so commit IDs on work items resolve. Kept on this computer only.</small>
      </label>
      {error && <div className="error">{error}</div>}
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!name.trim() || busy} onClick={save}>
          Save
        </button>
      </div>
    </Modal>
  );
}

/** Every project, archived ones included: restore, open, or delete for good. */
export function ManageProjectsDialog() {
  const { version, openProject, restoreProject, deleteProject, present } = useModel();
  const [all, setAll] = useState<Awaited<ReturnType<typeof backend.projects>>>([]);
  useEffect(() => {
    backend.projects(true).then(setAll, () => undefined);
  }, [version]);
  return (
    <Modal title="Projects">
      <ul className="manage-list">
        {all.map((project) => (
          <li key={project.id} className="manage-row">
            <span className="sidebar-key">{project.key}</span>
            <span className="manage-name">{project.name}</span>
            {project.archived ? (
              <button className="button small" onClick={() => restoreProject(project.id)}>
                Restore
              </button>
            ) : (
              <button
                className="button small"
                onClick={() => {
                  openProject(project.id);
                  present(null);
                }}
              >
                Open
              </button>
            )}
            <button className="button small destructive" onClick={() => deleteProject(project)}>
              Delete…
            </button>
          </li>
        ))}
      </ul>
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

/** A new module, or one to edit: name and description in one sheet. */
export function ModuleDialog({ module }: { module?: Module }) {
  const { saveModule, present, error } = useModel();
  const [name, setName] = useState(module?.name ?? "");
  const [description, setDescription] = useState(module?.description ?? "");
  const save = async () => {
    if (!name.trim()) return;
    if (await saveModule(module, name.trim(), description.trim())) present(null);
  };
  return (
    <Modal title={module ? "Edit module" : "New module"}>
      <label className="field">
        <span>Name</span>
        <input value={name} autoFocus onChange={(event) => setName(event.target.value)} onKeyDown={(event) => event.key === "Enter" && save()} />
      </label>
      <label className="field">
        <span>Description</span>
        <textarea rows={3} value={description} onChange={(event) => setDescription(event.target.value)} />
      </label>
      {error && <div className="error">{error}</div>}
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!name.trim()} onClick={save}>
          {module ? "Save" : "Create module"}
        </button>
      </div>
    </Modal>
  );
}

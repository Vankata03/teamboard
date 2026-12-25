import { useEffect, useState } from "react";
import { Module } from "../backend/types";
import { backend, useModel } from "../model";
import { IconPicker, ProjectIcon } from "./IconPicker";
import { ProjectConnectors } from "./ProjectConnectors";
import { LabelEdits, NO_LABEL_EDITS, ProjectLabels } from "./ProjectLabels";
import { Modal } from "./Dialogs";

const COLORS = ["indigo", "blue", "teal", "green", "orange", "pink", "purple", "red"];

/** Change Icon: a click on an icon saves it and closes. */
export function ProjectIconDialog({ projectId }: { projectId: string }) {
  const { projects, setProjectIcon, present } = useModel();
  const project = projects.find((p) => p.id === projectId);
  if (!project) return null;
  const pick = (icon: string) => {
    present(null);
    setProjectIcon(project.id, icon);
  };
  return (
    <Modal title={`Icon of ${project.name}`}>
      <IconPicker icon={project.icon} onPick={pick} />
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/**
 * Name, key, notes, labels and the linked Git working tree of the open project, saved together: when
 * the store refuses any of it, nothing is saved and what was typed stays.
 */
export function ProjectSettingsDialog() {
  const { projects, projectId, labels, saveProjectSettings, chooseFolder, present, error } = useModel();
  const project = projects.find((p) => p.id === projectId);
  const [name, setName] = useState(project?.name ?? "");
  const [key, setKey] = useState(project?.key ?? "");
  const [notes, setNotes] = useState(project?.notes ?? "");
  const [repository, setRepository] = useState("");
  const [icon, setIcon] = useState(project?.icon ?? "");
  const [pickingIcon, setPickingIcon] = useState(false);
  const [color, setColor] = useState(project?.color ?? "indigo");
  const [labelEdits, setLabelEdits] = useState<LabelEdits>(NO_LABEL_EDITS);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (project) backend.projectRepository(project.id).then((path) => setRepository(path ?? ""), () => undefined);
  }, [project?.id]);

  if (!project) return null;
  const chooseRepository = async () => {
    const path = await chooseFolder(repository.trim() || null);
    if (path) setRepository(path);
  };
  const save = async (then: "close" | "theme" = "close") => {
    setBusy(true);
    const edited = labels.filter((label) => labelEdits.changed[label.id]).map((label) => ({ ...label, ...labelEdits.changed[label.id] }));
    const saved = await saveProjectSettings({ ...project, name, key, notes, icon, color }, edited, labelEdits.added, repository.trim() || null);
    setBusy(false);
    if (saved) present(then === "theme" ? { kind: "themeEditor" } : null);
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
      <div className="field">
        <span>Icon</span>
        <div className="icon-field">
          <span className={`project-mark color-${color}`}>
            <ProjectIcon icon={icon} />
          </span>
          <button className="button small" aria-expanded={pickingIcon} onClick={() => setPickingIcon(!pickingIcon)}>
            {pickingIcon ? "Done choosing" : "Choose icon…"}
          </button>
        </div>
        {pickingIcon && (
          <IconPicker
            icon={icon}
            onPick={(picked) => {
              setIcon(picked);
              setPickingIcon(false);
            }}
          />
        )}
      </div>
      <div className="field">
        <span>Color</span>
        <div className="accent-row" role="radiogroup" aria-label="Color">
          {COLORS.map((each) => (
            <button
              key={each}
              role="radio"
              aria-checked={color === each}
              aria-label={each[0].toUpperCase() + each.slice(1)}
              className={`accent-dot color-${each}${color === each ? " current" : ""}`}
              style={{ background: "var(--label)" }}
              onClick={() => setColor(each)}
            />
          ))}
        </div>
      </div>
      <div className="field">
        <span>Theme</span>
        <button className="button" style={{ alignSelf: "flex-start" }} disabled={!name.trim() || busy} title="Saves these settings, then opens the theme editor" onClick={() => save("theme")}>
          Edit theme…
        </button>
      </div>
      <label className="field">
        <span>Notes</span>
        <textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} />
      </label>
      <div className="field">
        <label htmlFor="project-repository">Git repository</label>
        <div className="connector-inline">
          <input id="project-repository" value={repository} spellCheck={false} placeholder="Full path to the working tree" onChange={(event) => setRepository(event.target.value)} />
          <button className="button small" aria-label="Choose the Git repository's folder" onClick={chooseRepository}>
            Choose…
          </button>
        </div>
        <small>A local working tree, so commit IDs on work items resolve. Kept on this computer only.</small>
      </div>
      <ProjectLabels edits={labelEdits} onChange={setLabelEdits} />
      <ProjectConnectors projectId={project.id} />
      {error && <div className="error">{error}</div>}
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!name.trim() || busy} onClick={() => save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}

/** Every project, archived ones included: reorder, restore, open, or delete for good. */
export function ManageProjectsDialog() {
  const { version, projects, openProject, restoreProject, deleteProject, moveProject, present } = useModel();
  const [all, setAll] = useState<Awaited<ReturnType<typeof backend.projects>>>([]);
  useEffect(() => {
    backend.projects(true).then(setAll, () => undefined);
  }, [version, projects]);
  return (
    <Modal title="Projects">
      <ul className="manage-list">
        {all.map((project) => (
          <li key={project.id} className="manage-row">
            <span className="sidebar-key">{project.key}</span>
            <span className="manage-name">{project.name}</span>
            {!project.archived && (
              <>
                <button className="button small icon" aria-label={`Move ${project.name} up`} title="Move up" disabled={projects[0]?.id === project.id} onClick={() => moveProject(project.id, -1)}>
                  ↑
                </button>
                <button className="button small icon" aria-label={`Move ${project.name} down`} title="Move down" disabled={projects[projects.length - 1]?.id === project.id} onClick={() => moveProject(project.id, 1)}>
                  ↓
                </button>
              </>
            )}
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

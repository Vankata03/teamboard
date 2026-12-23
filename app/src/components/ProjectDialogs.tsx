import { useEffect, useState } from "react";
import { Module } from "../backend/types";
import { backend, useModel } from "../model";
import { ProjectConnectors } from "./ProjectConnectors";
import { Modal } from "./Dialogs";

const COLORS = ["indigo", "blue", "teal", "green", "orange", "pink", "purple", "red"];
const EMOJI = ["📁", "🚀", "🛠️", "🏠", "📚", "🎯", "💡", "🧪", "🎨", "📝", "🌱", "⚙️", "🐛", "📦", "🗂️", "🌍", "💼", "🎮", "🎵", "🏃", "🍳", "✈️", "💰", "❤️"];

/**
 * A project's icon as the sidebar shows it: an emoji, or nothing. Icons from the Mac app are SF
 * Symbol names (`hammer`), which this app can't draw, so they show as no icon.
 */
export function projectIcon(icon: string): string {
  return /^[\x00-\x7F]*$/.test(icon) ? "" : icon;
}

/** The icons to pick from, and none. `icon` is the current one, null when it's one this app can't draw. */
function IconGrid({ icon, onPick }: { icon: string | null; onPick(icon: string): void }) {
  return (
    <div className="emoji-grid" role="radiogroup" aria-label="Icon">
      {EMOJI.map((each) => (
        <button key={each} role="radio" aria-checked={icon === each} className={`emoji${icon === each ? " current" : ""}`} onClick={() => onPick(each)}>
          {each}
        </button>
      ))}
      <button role="radio" aria-checked={icon === ""} className={`emoji none${icon === "" ? " current" : ""}`} onClick={() => onPick("")}>
        No icon
      </button>
    </div>
  );
}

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
      <IconGrid icon={project.icon && !projectIcon(project.icon) ? null : project.icon} onPick={pick} />
      <div className="dialog-buttons">
        <button className="button" autoFocus onClick={() => present(null)}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

/** Name, key, notes and the linked Git working tree of the open project, saved together. */
export function ProjectSettingsDialog() {
  const { projects, projectId, saveProjectSettings, present, error } = useModel();
  const project = projects.find((p) => p.id === projectId);
  const [name, setName] = useState(project?.name ?? "");
  const [key, setKey] = useState(project?.key ?? "");
  const [notes, setNotes] = useState(project?.notes ?? "");
  const [repository, setRepository] = useState("");
  const [icon, setIcon] = useState(projectIcon(project?.icon ?? ""));
  const [color, setColor] = useState(project?.color ?? "indigo");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (project) backend.projectRepository(project.id).then((path) => setRepository(path ?? ""), () => undefined);
  }, [project?.id]);

  if (!project) return null;
  const save = async (then: "close" | "theme" = "close") => {
    setBusy(true);
    // An SF Symbol name from the Mac app stays unless an emoji or "No icon" replaces it.
    const keptIcon = icon || (projectIcon(project.icon) ? "" : project.icon);
    const saved = await saveProjectSettings({ ...project, name, key, notes, icon: keptIcon, color }, repository.trim() || null);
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
        <IconGrid icon={icon} onPick={setIcon} />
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
      <label className="field">
        <span>Git repository</span>
        <input value={repository} placeholder="C:\path\to\working\tree" onChange={(event) => setRepository(event.target.value)} />
        <small>A local working tree, so commit IDs on work items resolve. Kept on this computer only.</small>
      </label>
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

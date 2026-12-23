import { useEffect, useRef, useState } from "react";
import { Project } from "../backend/types";
import { useModel } from "../model";
import { commandShortcut } from "../commands";

/** The open project's name in the page header. A double-click, or Rename, edits it in place. */
export function ProjectTitle({ project }: { project: Project }) {
  const renaming = useModel((state) => state.renamingProjectId === project.id);
  const renameProject = useModel((state) => state.renameProject);
  if (renaming) return <NameField key={project.id} project={project} />;
  return (
    <h1 title={`Double-click to rename (${commandShortcut("rename-project")})`} onDoubleClick={() => renameProject(project)}>
      {project.name}
    </h1>
  );
}

/** Enter or leaving the field saves, Escape cancels, and an empty name changes nothing. */
function NameField({ project }: { project: Project }) {
  const finishRename = useModel((state) => state.finishRenamingProject);
  const [name, setName] = useState(project.name);
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => field.current?.select(), []);

  // Closing takes the focus away, which would end the edit a second time.
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    finishRename(save && name.trim() !== project.name ? name.trim() : "");
  };
  return (
    <input
      ref={field}
      className="project-title-field"
      aria-label="Project name"
      autoFocus
      value={name}
      size={Math.max(8, name.length + 1)}
      onChange={(event) => setName(event.target.value)}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        if (event.key === "Escape") finish(false);
        else if (event.key === "Enter" && !event.nativeEvent.isComposing) finish(true);
      }}
    />
  );
}

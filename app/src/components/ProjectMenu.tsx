import { Project } from "../backend/types";
import { commandShortcut } from "../commands";
import { useModel } from "../model";
import { ContextMenu, MenuItem } from "./Menu";

/**
 * The project menu, the same wherever a project is: the page header's ⋯, a sidebar row's or a Home
 * tile's right-click (the Mac app's `ProjectMenu.items`). Items that work on the open project open
 * this one first.
 */
export function projectMenuItems(project: Project): (MenuItem | null)[] {
  const model = useModel.getState();
  const open = !model.home && model.projectId === project.id;
  const then = (work: () => void) => async () => {
    if (!open) await useModel.getState().openProject(project.id);
    work();
  };
  const archived = open && model.view === "archived";
  const edit = model.may("edit", project.id);
  const groups: MenuItem[][] = [
    [
      ...(open ? [] : [{ label: "Open", run: () => model.openProject(project.id) }]),
      ...(edit
        ? [
            { label: "Rename project…", shortcut: commandShortcut("rename-project"), run: () => model.renameProject(project) },
            { label: "Change icon…", shortcut: commandShortcut("change-icon"), run: () => model.present({ kind: "projectIcon", projectId: project.id }) },
            { label: "Project settings…", shortcut: commandShortcut("project-settings"), run: then(() => useModel.getState().present({ kind: "projectSettings" })) },
            { label: "Edit theme…", shortcut: commandShortcut("edit-theme"), run: then(() => useModel.getState().present({ kind: "themeEditor" })) },
          ]
        : []),
    ],
    edit
      ? [
          { label: "New lane…", shortcut: commandShortcut("new-lane"), run: then(() => useModel.getState().newLane()) },
          { label: "New module…", shortcut: commandShortcut("new-module"), run: then(() => useModel.getState().present({ kind: "module" })) },
        ]
      : [],
    [
      { label: "Export project…", shortcut: commandShortcut("export-project"), run: () => model.exportData(project.id) },
      { label: "Archived work items", shortcut: commandShortcut("archived-items"), checked: archived, run: then(() => useModel.getState().setView(archived ? "board" : "archived")) },
      { label: "Manage projects…", shortcut: commandShortcut("manage-projects"), run: () => model.present({ kind: "manageProjects" }) },
    ],
    [
      ...(edit ? [{ label: "Archive project…", shortcut: commandShortcut("archive-project"), destructive: true, run: () => model.archiveProject(project) }] : []),
      ...(model.may("deleteProject") ? [{ label: "Delete project…", shortcut: commandShortcut("delete-project"), destructive: true, run: () => model.deleteProject(project) }] : []),
    ],
  ];
  // A separator between the groups that have something in them.
  return groups.filter((group) => group.length > 0).flatMap((group, index) => (index > 0 ? [null, ...group] : group));
}

/** A project's right-click menu at a point. */
export function ProjectContextMenu({ projectId, x, y }: { projectId: string; x: number; y: number }) {
  const project = useModel((state) => state.projects.find((p) => p.id === projectId));
  const present = useModel((state) => state.present);
  if (!project) return null;
  return <ContextMenu label={`${project.name} project actions`} items={projectMenuItems(project)} x={x} y={y} onClose={() => present(null)} />;
}

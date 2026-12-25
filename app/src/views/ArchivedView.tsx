import { Project } from "../backend/types";
import { useModel } from "../model";

/** The project's archived work items: hidden from the board and search, kept until restored. */
export function ArchivedView({ project }: { project: Project }) {
  const archived = useModel((state) => state.archived);
  const restoreTask = useModel((state) => state.restoreTask);
  const setView = useModel((state) => state.setView);
  const deleteTask = useModel((state) => state.deleteTask);
  const may = useModel((state) => state.may("edit", project.id));
  return (
    <div className="list">
      <div className="list-header">
        Archived work items
        <span className="lane-count">{archived.length}</span>
        <button className="button small" onClick={() => setView("board")}>
          Back to board
        </button>
      </div>
      {archived.map((task) => (
        <div key={task.id} className="list-row">
          <span className="card-id">
            {project.key}-{task.number}
          </span>
          <span className="list-title">{task.title}</span>
          {may && (
            <>
              <button className="button small" onClick={() => restoreTask(task.id)}>
                Restore
              </button>
              <button className="button small destructive" onClick={() => deleteTask(task)}>
                Delete…
              </button>
            </>
          )}
        </div>
      ))}
      {archived.length === 0 && <div className="empty">Nothing archived in {project.name}.</div>}
    </div>
  );
}

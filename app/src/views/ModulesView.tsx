import { useModel } from "../model";

/** The project's modules as cards with their progress; each opens its editor or its items. */
export function ModulesView() {
  const { modules, tasks, pins, present, deleteModule, setFilters, setView, pinItem, unpinItem, may } = useModel();
  const edit = may("edit");
  return (
    <div className="manage-page">
      {edit && (
        <div className="add-row">
          <button className="button" onClick={() => present({ kind: "module" })}>
            New module
          </button>
        </div>
      )}
      <div className="module-grid">
        {modules.map((module) => {
          const own = tasks.filter((task) => task.module_id === module.id);
          const done = own.filter((task) => task.status === "done").length;
          return (
            <article key={module.id} className="module-card" aria-label={module.name}>
              <h3>{module.name}</h3>
              {module.description && <p className="module-description">{module.description}</p>}
              <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={own.length} aria-valuenow={done}>
                <div style={{ width: own.length ? `${(done / own.length) * 100}%` : 0 }} />
              </div>
              <div className="module-footer">
                <span className="manage-count">
                  {done} of {own.length} done
                </span>
                <button
                  className="button small"
                  onClick={() => {
                    setFilters({ kinds: [], priorities: [], labels: [], module: module.id });
                    setView("board");
                  }}
                >
                  View on board
                </button>
                {edit && (
                  <>
                    <button className="button small" onClick={() => present({ kind: "module", module })}>
                      Edit
                    </button>
                    {pins.some((pin) => pin.kind === "module" && pin.item_id === module.id) ? (
                      <button className="button small" onClick={() => unpinItem("module", module.id)}>
                        Unpin
                      </button>
                    ) : (
                      <button className="button small" onClick={() => pinItem("module", module.id)}>
                        Pin
                      </button>
                    )}
                    <button className="button small destructive" onClick={() => deleteModule(module)}>
                      Delete
                    </button>
                  </>
                )}
              </div>
            </article>
          );
        })}
        {modules.length === 0 && <div className="empty">No modules yet. A module groups work items that ship together.</div>}
      </div>
    </div>
  );
}

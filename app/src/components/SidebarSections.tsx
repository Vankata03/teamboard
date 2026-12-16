import { NO_FILTERS } from "../display";
import { useModel } from "../model";
import { Menu } from "./Menu";

/** A titled sidebar section that folds; which ones are folded is kept between launches. */
function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  const { folded, toggleSection } = useModel();
  const shut = folded.includes(id);
  return (
    <section className="sidebar-section" aria-label={title}>
      <button className="sidebar-section-title" aria-expanded={!shut} onClick={() => toggleSection(id)}>
        <span className="swimlane-chevron">{shut ? "▸" : "▾"}</span>
        {title}
      </button>
      {!shut && children}
    </section>
  );
}

/** The open project's pinned items, modules, and labels, under the project list. */
export function SidebarSections() {
  const { projects, projectId, pins, tasks, modules, labels, filters, view, openTask, setFilters, setView, movePin, unpinItem } = useModel();
  const project = projects.find((p) => p.id === projectId);
  if (!project) return null;
  const showBoard = (next: typeof filters) => {
    setFilters(next);
    if (view !== "board") setView("board");
  };
  const visible = pins.filter((pin) => pin.kind !== "cycle");
  return (
    <>
      {visible.length > 0 && (
        <Section id="pinned" title="Pinned">
          {visible.map((pin, index) => {
            const task = pin.kind === "task" ? tasks.find((each) => each.id === pin.item_id) : undefined;
            const module = pin.kind === "module" ? modules.find((each) => each.id === pin.item_id) : undefined;
            if (!task && !module) return null;
            const title = task ? `${project.key}-${task.number} ${task.title}` : (module?.name ?? "");
            return (
              <div key={pin.id} className="sidebar-row pin-row">
                <button className="pin-open" title={title} onClick={() => (task ? openTask(task) : showBoard({ ...NO_FILTERS, module: pin.item_id }))}>
                  <span className="sidebar-key">{task ? "●" : "▣"}</span>
                  <span className="pin-title">{task ? task.title : module?.name}</span>
                </button>
                <Menu
                  label="⋯"
                  title={`${title} pin actions`}
                  items={[
                    { label: "Move up", disabled: index === 0, run: () => movePin(pin, -1) },
                    { label: "Move down", disabled: index === visible.length - 1, run: () => movePin(pin, 1) },
                    null,
                    { label: "Unpin", run: () => unpinItem(pin.kind, pin.item_id) },
                  ]}
                />
              </div>
            );
          })}
        </Section>
      )}
      {modules.length > 0 && (
        <Section id="modules" title="Modules">
          {modules.map((module) => (
            <button key={module.id} className={`sidebar-row${filters.module === module.id ? " current" : ""}`} onClick={() => showBoard({ ...NO_FILTERS, module: module.id })}>
              <span className="sidebar-key">▣</span>
              {module.name}
            </button>
          ))}
        </Section>
      )}
      {labels.length > 0 && (
        <Section id="labels" title="Labels">
          {labels.map((label) => (
            <button
              key={label.id}
              className={`sidebar-row${filters.labels.length === 1 && filters.labels[0] === label.id ? " current" : ""}`}
              onClick={() => showBoard({ ...NO_FILTERS, labels: [label.id] })}
            >
              <span className="sidebar-key">
                <span className={`swatch color-${label.color}`} />
              </span>
              {label.name}
            </button>
          ))}
        </Section>
      )}
    </>
  );
}

import { Project } from "../backend/types";
import { NO_FILTERS } from "../display";
import { useModel } from "../model";
import { PageData } from "../pager";
import { Menu } from "./Menu";
import { Reorder, useReorderItem } from "./Reorder";

/** A pinned item's row: drag it into order, or use its ⋯ menu. */
function PinRow({ id, children }: { id: string; children: React.ReactNode }) {
  const item = useReorderItem(id, { disabled: !useModel((state) => state.may("edit")) });
  return (
    <div ref={item.ref} style={item.style} className={`sidebar-row pin-row${item.dragging ? " dragging" : ""}`} {...item.handle}>
      {children}
    </div>
  );
}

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

/** A project's page in the sidebar: its pinned items, modules, and labels, under the project list. */
export function SidebarSections({ project, pins, tasks, modules, labels }: { project: Project } & PageData) {
  const { filters, view, openTask, setFilters, setView, movePin, movePinTo, unpinItem, may } = useModel();
  const showBoard = (next: typeof filters) => {
    setFilters(next);
    if (view !== "board") setView("board");
  };
  const visible = pins.filter((pin) => pin.kind !== "cycle");
  return (
    <>
      {visible.length > 0 && (
        <Section id="pinned" title="Pinned">
          <Reorder ids={visible.map((pin) => pin.id)} onMove={(id, over) => movePinTo(id, pins.findIndex((pin) => pin.id === over))}>
          {/* The place counts hidden pins too, as the store does. */}
          {visible.map((pin, index) => {
            const task = pin.kind === "task" ? tasks.find((each) => each.id === pin.item_id) : undefined;
            const module = pin.kind === "module" ? modules.find((each) => each.id === pin.item_id) : undefined;
            if (!task && !module) return null;
            const title = task ? `${project.key}-${task.number} ${task.title}` : (module?.name ?? "");
            return (
              <PinRow key={pin.id} id={pin.id}>
                <button className="pin-open" title={title} onClick={() => (task ? openTask(task) : showBoard({ ...NO_FILTERS, module: pin.item_id }))}>
                  <span className="sidebar-key">{task ? "●" : "▣"}</span>
                  <span className="pin-title">{task ? task.title : module?.name}</span>
                </button>
                {may("edit", project.id) && (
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
                )}
              </PinRow>
            );
          })}
          </Reorder>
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

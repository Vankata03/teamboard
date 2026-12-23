import { Priority, TaskKind } from "../backend/types";
import { CARD_FIELDS, DoneWindow, Filters, filtering, NO_FILTERS } from "../display";
import { useModel } from "../model";
import { Popover } from "./Popover";
import { SettingRow } from "./SettingRow";

const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];
const PRIORITIES: Priority[] = ["urgent", "high", "medium", "low", "none"];
const title = (word: string) => word[0].toUpperCase() + word.slice(1);

function activeCount(filters: Filters): number {
  return filters.kinds.length + filters.priorities.length + filters.labels.length + (filters.module ? 1 : 0);
}

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((other) => other !== value) : [...list, value];
}

/** Type, priority, labels and module filters for the board and list. */
export function FilterMenu() {
  const { filters, setFilters, labels, modules } = useModel();
  return (
    <Popover label={filtering(filters) ? `Filters · ${activeCount(filters)}` : "Filters"} title="Filters" active={filtering(filters)}>
      <fieldset className="choice-group">
        <legend>Type</legend>
        {KINDS.map((kind) => (
          <label key={kind} className="choice">
            <input type="checkbox" checked={filters.kinds.includes(kind)} onChange={() => setFilters({ ...filters, kinds: toggle(filters.kinds, kind) })} />
            {title(kind)}
          </label>
        ))}
      </fieldset>
      <fieldset className="choice-group">
        <legend>Priority</legend>
        {PRIORITIES.map((priority) => (
          <label key={priority} className="choice">
            <input type="checkbox" checked={filters.priorities.includes(priority)} onChange={() => setFilters({ ...filters, priorities: toggle(filters.priorities, priority) })} />
            {priority === "none" ? "No priority" : title(priority)}
          </label>
        ))}
      </fieldset>
      {labels.length > 0 && (
        <fieldset className="choice-group">
          <legend>Labels</legend>
          {labels.map((label) => (
            <label key={label.id} className="choice">
              <input type="checkbox" checked={filters.labels.includes(label.id)} onChange={() => setFilters({ ...filters, labels: toggle(filters.labels, label.id) })} />
              <span className={`swatch color-${label.color}`} />
              {label.name}
            </label>
          ))}
        </fieldset>
      )}
      {modules.length > 0 && (
        <label className="field">
          <span>Module</span>
          <select value={filters.module ?? ""} onChange={(event) => setFilters({ ...filters, module: event.target.value || null })}>
            <option value="">Any module</option>
            <option value="none">No module</option>
            {modules.map((module) => (
              <option key={module.id} value={module.id}>
                {module.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <button className="button small" disabled={!filtering(filters)} onClick={() => setFilters(NO_FILTERS)}>
        Clear filters
      </button>
    </Popover>
  );
}

const WINDOWS: { value: DoneWindow; label: string }[] = [
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: "all", label: "All" },
];

/** Swimlanes, card fields, the backlog column, density, and how far back Done lanes reach. */
export function DisplayChoices({ swimlanes }: { swimlanes: boolean }) {
  const { display, setDisplay } = useModel();
  return (
    <>
      {swimlanes && (
        <SettingRow id="swimlanes">
          <label className="field">
            <span>Swimlanes</span>
            <select value={display.swimlanes} onChange={(event) => setDisplay({ ...display, swimlanes: event.target.value as typeof display.swimlanes })}>
              <option value="none">None</option>
              <option value="module">Module</option>
              <option value="priority">Priority</option>
              <option value="label">Label</option>
            </select>
          </label>
        </SettingRow>
      )}
      <fieldset className="choice-group">
        <legend>Card fields</legend>
        {CARD_FIELDS.map(({ field, label }) => (
          <SettingRow key={field} id={`field-${field}`}>
            <label className="choice">
              <input type="checkbox" checked={display.fields[field]} onChange={() => setDisplay({ ...display, fields: { ...display.fields, [field]: !display.fields[field] } })} />
              {label}
            </label>
          </SettingRow>
        ))}
      </fieldset>
      <SettingRow id="backlog">
        <label className="choice">
          <input type="checkbox" checked={display.backlog} onChange={() => setDisplay({ ...display, backlog: !display.backlog })} />
          Show the backlog on the board
        </label>
      </SettingRow>
      <SettingRow id="density">
        <label className="field">
          <span>Density</span>
          <select value={display.density} onChange={(event) => setDisplay({ ...display, density: event.target.value as typeof display.density })}>
            <option value="comfortable">Comfortable</option>
            <option value="compact">Compact</option>
          </select>
        </label>
      </SettingRow>
      <SettingRow id="doneWindow">
        <label className="field">
          <span>Done lanes show</span>
          <select value={display.doneWindow} onChange={(event) => setDisplay({ ...display, doneWindow: event.target.value as DoneWindow })}>
            {WINDOWS.map((each) => (
              <option key={each.value} value={each.value}>
                {each.label}
              </option>
            ))}
          </select>
        </label>
      </SettingRow>
    </>
  );
}

/** The layout, and the same choices as Settings › Board. */
export function DisplayMenu() {
  const { display, setDisplay } = useModel();
  return (
    <Popover label="Display" title="Display">
      <div className="segmented" role="radiogroup" aria-label="Layout">
        {(["board", "list"] as const).map((layout) => (
          <button key={layout} role="radio" aria-checked={display.layout === layout} className={`tab${display.layout === layout ? " current" : ""}`} onClick={() => setDisplay({ ...display, layout })}>
            {layout === "board" ? "Board" : "List"}
          </button>
        ))}
      </div>
      <DisplayChoices swimlanes={display.layout === "board"} />
    </Popover>
  );
}

import { useEffect, useState } from "react";
import { Label } from "../backend/types";
import { useModel } from "../model";

export const LABEL_COLORS = ["red", "orange", "yellow", "green", "mint", "teal", "cyan", "blue", "indigo", "purple", "pink", "brown", "gray"];

/** The project's labels: add, rename, recolor and delete them, and see how many items have each. */
export function LabelsView() {
  const { labels, tasks, createLabel, setFilters, setView, may } = useModel();
  const [name, setName] = useState("");
  const [color, setColor] = useState(LABEL_COLORS[labels.length % LABEL_COLORS.length]);
  const add = async () => {
    if (!name.trim()) return;
    await createLabel(name.trim(), color);
    setName("");
    setColor(LABEL_COLORS[(labels.length + 1) % LABEL_COLORS.length]);
  };
  return (
    <div className="manage-page">
      {may("edit") && (
        <form
          className="add-row"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <ColorPicker value={color} onChange={setColor} />
          <input aria-label="New label name" placeholder="New label" value={name} onChange={(event) => setName(event.target.value)} />
          <button className="button" disabled={!name.trim()}>
            Add label
          </button>
        </form>
      )}
      <ul className="manage-list">
        {labels.map((label) => (
          <LabelRow
            key={label.id}
            label={label}
            count={tasks.filter((task) => task.label_ids.includes(label.id)).length}
            onShow={() => {
              setFilters({ kinds: [], priorities: [], labels: [label.id], module: null });
              setView("board");
            }}
          />
        ))}
        {labels.length === 0 && <li className="empty">No labels yet.</li>}
      </ul>
    </div>
  );
}

function LabelRow({ label, count, onShow }: { label: Label; count: number; onShow(): void }) {
  const { updateLabel, deleteLabel, may } = useModel();
  const edit = may("edit");
  const [name, setName] = useState(label.name);
  // Renamed elsewhere: the field follows, or leaving it would save the old name back.
  useEffect(() => setName(label.name), [label.name]);
  const rename = () => {
    if (name.trim() && name.trim() !== label.name) updateLabel({ ...label, name: name.trim() });
    else setName(label.name);
  };
  return (
    <li className="manage-row">
      {edit ? <ColorPicker value={label.color} onChange={(color) => updateLabel({ ...label, color })} /> : <span className={`swatch color-${label.color}`} />}
      <input readOnly={!edit} aria-label={`${label.name} name`} value={name} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => event.key === "Enter" && (event.target as HTMLInputElement).blur()} />
      <span className="manage-count">
        {count} item{count === 1 ? "" : "s"}
      </span>
      <button className="button small" onClick={onShow}>
        View on board
      </button>
      {edit && (
        <button className="button small destructive" onClick={() => deleteLabel(label)}>
          Delete
        </button>
      )}
    </li>
  );
}

export function ColorPicker({ value, label = "Color", onChange }: { value: string; label?: string; onChange(color: string): void }) {
  return (
    <label className={`color-picker color-${value}`} title="Color">
      <span className="swatch" />
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        {LABEL_COLORS.map((color) => (
          <option key={color} value={color}>
            {color[0].toUpperCase() + color.slice(1)}
          </option>
        ))}
      </select>
    </label>
  );
}

import { useState } from "react";
import { Task } from "../backend/types";
import { useModel } from "../model";
import { LABEL_COLORS } from "../views/LabelsView";
import { Popover } from "./Popover";

/** The work item's labels as chips, and "+" to add, remove or create one. */
export function LabelEditor({ task }: { task: Task }) {
  const labels = useModel((state) => state.labels);
  const may = useModel((state) => state.may("edit", task.project_id));
  const own = labels.filter((label) => task.label_ids.includes(label.id));
  return (
    <div className="label-picker label-editor">
      {own.map((label) => (
        <span key={label.id} className={`chip label-chip on color-${label.color}`}>
          {label.name}
        </span>
      ))}
      {own.length === 0 && <span className="label-none">None</span>}
      {may && (
        <Popover label="+" title="Add or remove labels" name="Add or remove labels" fromLeft>
          <LabelChoices task={task} />
        </Popover>
      )}
    </div>
  );
}

function LabelChoices({ task }: { task: Task }) {
  const { labels, setTaskLabels, createLabel, present } = useModel();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const name = typed.trim();
  const same = (text: string) => text.toLowerCase() === name.toLowerCase();
  const shown = labels.filter((label) => label.name.toLowerCase().includes(name.toLowerCase()));
  const exact = labels.find((label) => same(label.name));

  const toggle = (id: string) => {
    // The newest copy, so two quick changes both stay.
    const now = useModel.getState().tasks.find((each) => each.id === task.id) ?? task;
    return setTaskLabels(now, now.label_ids.includes(id) ? now.label_ids.filter((other) => other !== id) : [...now.label_ids, id]);
  };
  const create = async () => {
    if (!name || busy) return;
    setBusy(true);
    const label = await createLabel(name, LABEL_COLORS[labels.length % LABEL_COLORS.length]);
    if (label) {
      setTyped("");
      await toggle(label.id);
    }
    setBusy(false);
  };

  return (
    <>
      <input
        className="label-search"
        aria-label="Find or create a label"
        placeholder="Find or create a label"
        autoFocus
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || !name) return;
          event.preventDefault();
          if (!exact) return create();
          setTyped("");
          toggle(exact.id);
        }}
      />
      {shown.length > 0 && (
        <div className="choice-group" role="group" aria-label="Labels">
          {shown.map((label) => (
            <label key={label.id} className="choice">
              <input type="checkbox" checked={task.label_ids.includes(label.id)} onChange={() => toggle(label.id)} />
              <span className={`swatch color-${label.color}`} />
              {label.name}
            </label>
          ))}
        </div>
      )}
      {name && !exact && (
        <button className="button small" disabled={busy} onClick={create}>
          Create “{name}”
        </button>
      )}
      <button className="button small" onClick={() => present({ kind: "projectSettings" })}>
        Manage labels…
      </button>
    </>
  );
}

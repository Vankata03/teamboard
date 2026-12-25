import { useState } from "react";
import { Label } from "../backend/types";
import { backend, useModel } from "../model";
import { ColorPicker } from "../views/LabelsView";

/** Label edits not saved yet: new names and colors by label id, and a label typed but not added. */
export interface LabelEdits {
  changed: Record<string, { name: string; color: string }>;
  added: { name: string; color: string };
}
export const NO_LABEL_EDITS: LabelEdits = { changed: {}, added: { name: "", color: "blue" } };

/**
 * The Labels part of Project Settings. Names, colors and a label typed in the last row wait for the
 * dialog's Save. Add and Delete apply at once, as in the Mac app; Delete asks in its row first, since
 * a question over the window would close the dialog.
 */
export function ProjectLabels({ edits, onChange }: { edits: LabelEdits; onChange(edits: LabelEdits): void }) {
  const { labels, tasks, createLabel, reload, noteRefusal } = useModel();
  const [asking, setAsking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const change = (label: Label, patch: Partial<{ name: string; color: string }>) => {
    const next = { ...(edits.changed[label.id] ?? { name: label.name, color: label.color }), ...patch };
    const changed = { ...edits.changed, [label.id]: next };
    if (next.name === label.name && next.color === label.color) delete changed[label.id];
    onChange({ ...edits, changed });
  };
  const add = async () => {
    const { name, color } = edits.added;
    if (name.trim() && (await createLabel(name.trim(), color))) onChange({ ...edits, added: { name: "", color } });
  };
  const remove = async (label: Label) => {
    setAsking(null);
    try {
      await backend.deleteLabel(label.id);
      setError(null);
      const { [label.id]: _, ...changed } = edits.changed;
      onChange({ ...edits, changed });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      noteRefusal(failure);
    }
    await reload();
  };

  return (
    <div className="field" role="group" aria-label="Labels">
      <span>Labels</span>
      <ul className="manage-list project-labels">
        {labels.map((label) => {
          const { name, color } = edits.changed[label.id] ?? label;
          const count = tasks.filter((task) => task.label_ids.includes(label.id)).length;
          return (
            <li key={label.id} className="manage-row">
              <ColorPicker value={color} label={`${label.name} color`} onChange={(color) => change(label, { color })} />
              <input aria-label={`${label.name} name`} value={name} onChange={(event) => change(label, { name: event.target.value })} />
              {asking === label.id ? (
                <>
                  <small>{count ? `On ${count} work item${count === 1 ? "" : "s"}.` : "Not used."}</small>
                  <button className="button small destructive" autoFocus onClick={() => remove(label)}>
                    Delete now
                  </button>
                  <button className="button small" onClick={() => setAsking(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <button className="button small" aria-label={`Delete the label ${label.name}`} onClick={() => setAsking(label.id)}>
                  Delete…
                </button>
              )}
            </li>
          );
        })}
        <li className="manage-row">
          <ColorPicker value={edits.added.color} label="New label color" onChange={(color) => onChange({ ...edits, added: { ...edits.added, color } })} />
          <input
            aria-label="New label"
            placeholder="New label"
            value={edits.added.name}
            onChange={(event) => onChange({ ...edits, added: { ...edits.added, name: event.target.value } })}
            onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && add()}
          />
          <button className="button small" disabled={!edits.added.name.trim()} onClick={add}>
            Add
          </button>
        </li>
      </ul>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

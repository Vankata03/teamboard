import { useCallback, useEffect, useRef, useState } from "react";
import { Priority, Task, TaskKind } from "./backend/types";
import { MarkdownEditor } from "./editor/MarkdownEditor";
import { useModel } from "./model";

const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];

/**
 * The selected work item. Title and notes save after a 2 s pause, on Return in the title, or on
 * leaving the field, as in the Mac app; every other property saves at once.
 */
export function TaskPanel({ task, projectKey }: { task: Task; projectKey: string }) {
  const { lanes, labels, saveTask, moveTask, setTaskLabels, select } = useModel();
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const timer = useRef<number>(undefined);
  const latest = useRef({ title, notes, task });
  latest.current = { title, notes, task };

  // Another connection changed the text while this field wasn't being edited: show the new text.
  useEffect(() => setTitle((current) => (document.activeElement?.classList.contains("panel-title") ? current : task.title)), [task.title]);
  useEffect(() => setNotes((current) => (document.activeElement?.closest(".markdown-editor") ? current : task.notes)), [task.notes]);

  const saveText = useCallback(() => {
    window.clearTimeout(timer.current);
    const { title, notes, task } = latest.current;
    const trimmed = title.trim() || task.title;
    if (trimmed === task.title && notes === task.notes) return;
    saveTask({ ...task, title: trimmed, notes });
  }, [saveTask]);

  const later = () => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(saveText, 2000);
  };
  // Leaving the item saves what's pending.
  useEffect(() => () => saveText(), [saveText]);

  const toggleLabel = (id: string) => {
    const ids = task.label_ids.includes(id) ? task.label_ids.filter((other) => other !== id) : [...task.label_ids, id];
    setTaskLabels(task, ids);
  };

  return (
    <aside className="panel" aria-label="Work item">
      <header className="panel-header">
        <span className="card-id">
          {projectKey}-{task.number}
        </span>
        <button className="button" onClick={() => select(null)}>
          Close
        </button>
      </header>
      <input
        className="panel-title"
        aria-label="Title"
        value={title}
        onChange={(event) => (setTitle(event.target.value), later())}
        onBlur={saveText}
        onKeyDown={(event) => event.key === "Enter" && saveText()}
      />
      <div className="properties">
        <label className="property">
          <span>Status</span>
          <select value={task.lane_id} onChange={(event) => moveTask(task.id, event.target.value, 0)}>
            {lanes.map((lane) => (
              <option key={lane.id} value={lane.id}>
                {lane.name}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Priority</span>
          <select value={task.priority} onChange={(event) => saveTask({ ...task, priority: event.target.value as Priority })}>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {priority === "none" ? "No priority" : priority[0].toUpperCase() + priority.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Type</span>
          <select value={task.kind} onChange={(event) => saveTask({ ...task, kind: event.target.value as TaskKind })}>
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind[0].toUpperCase() + kind.slice(1)}
              </option>
            ))}
          </select>
        </label>
        {labels.length > 0 && (
          <div className="property">
            <span>Labels</span>
            <div className="label-picker">
              {labels.map((label) => (
                <button
                  key={label.id}
                  className={`chip label-chip color-${label.color}${task.label_ids.includes(label.id) ? " on" : ""}`}
                  aria-pressed={task.label_ids.includes(label.id)}
                  onClick={() => toggleLabel(label.id)}
                >
                  {label.name}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <MarkdownEditor value={notes} placeholder="Notes" onChange={(text) => (setNotes(text), later())} onBlur={saveText} />
    </aside>
  );
}

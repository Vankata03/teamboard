import { useRef, useState } from "react";
import { Priority, Task, TaskKind } from "../backend/types";
import { addDays } from "../dates";
import { today } from "../display";
import { MarkdownEditor } from "../editor/MarkdownEditor";
import { Begun, desktop, TaskDraft, useModel } from "../model";
import { Modal } from "./Dialogs";
import { DueDatePicker } from "./DueDatePicker";

const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];
const DUE_PRESETS = [
  { label: "Today", days: 0 },
  { label: "Tomorrow", days: 1 },
  { label: "In a week", days: 7 },
  { label: "In two weeks", days: 14 },
];
const title = (word: string) => word[0].toUpperCase() + word.slice(1);

/**
 * The work item sheet. New: every field at once, created at the end of its lane that Settings says; "Create more"
 * keeps it open, with the same lane and properties, for the next item. With `task` it edits that
 * item instead, saved together on Save.
 */
export function NewTaskSheet({ laneId, task }: { laneId?: string; task?: Task }) {
  const { lanes, labels, modules, filters, createTaskFrom, saveTaskFrom, present, error } = useModel();
  const start = laneId ?? (lanes.find((lane) => lane.status === "todo") ?? lanes[0])?.id ?? "";
  const editing = (task: Task): TaskDraft => ({
    laneId: task.lane_id,
    title: task.title,
    notes: task.notes,
    priority: task.priority,
    kind: task.kind,
    moduleId: task.module_id,
    labelIds: task.label_ids,
    dueDate: task.due_date,
    commitId: task.commit_id,
  });
  const blank = (): TaskDraft => ({
    laneId: start,
    title: "",
    notes: "",
    priority: "none",
    kind: "task",
    // An item made while the board shows one module belongs to it.
    moduleId: filters.module && filters.module !== "none" ? filters.module : null,
    labelIds: [],
    dueDate: null,
    commitId: null,
  });
  /** The item as the sheet opened, with what has been saved from here: only what was changed here is. */
  const begun = useRef<Begun>({ task });
  const [draft, setDraft] = useState<TaskDraft>(() => (task ? editing(task) : blank()));
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  // A new editor for each item, so "Create more" starts with empty notes.
  const [round, setRound] = useState(0);
  const change = (patch: Partial<TaskDraft>) => setDraft({ ...draft, ...patch });

  const create = async () => {
    if (!draft.title.trim() || busy) return;
    setBusy(true);
    const clean = { ...draft, title: draft.title.trim(), commitId: draft.commitId?.trim() || null };
    const created = task ? await saveTaskFrom(begun.current, clean) : await createTaskFrom(clean, begun.current);
    setBusy(false);
    if (!created) return;
    if (more && !task) {
      begun.current = {};
      setDraft({ ...draft, title: "", notes: "" });
      setRound(round + 1);
    } else present(null);
  };

  return (
    <Modal title={task ? "Edit work item" : "New work item"} wide>
      <input
        className="sheet-title"
        aria-label="Title"
        placeholder="Title"
        autoFocus
        value={draft.title}
        onChange={(event) => change({ title: event.target.value })}
        onKeyDown={(event) => event.key === "Enter" && create()}
      />
      <div className="sheet-notes">
        <MarkdownEditor key={round} value={draft.notes} placeholder="Notes" minHeight={220} maxHeight={460} onChange={(notes) => setDraft((current) => ({ ...current, notes }))} />
      </div>
      <div className="sheet-properties">
        <label className="field">
          <span>Status</span>
          <select value={draft.laneId} onChange={(event) => change({ laneId: event.target.value })}>
            {lanes.map((lane) => (
              <option key={lane.id} value={lane.id}>
                {lane.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Priority</span>
          <select value={draft.priority} onChange={(event) => change({ priority: event.target.value as Priority })}>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {priority === "none" ? "No priority" : title(priority)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Type</span>
          <select value={draft.kind} onChange={(event) => change({ kind: event.target.value as TaskKind })}>
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {title(kind)}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Module</span>
          <select value={draft.moduleId ?? ""} onChange={(event) => change({ moduleId: event.target.value || null })}>
            <option value="">No module</option>
            {modules.map((module) => (
              <option key={module.id} value={module.id}>
                {module.name}
              </option>
            ))}
          </select>
        </label>
        <div className="field">
          <span>Due</span>
          <DueDatePicker value={draft.dueDate} onChange={(dueDate) => change({ dueDate })} />
        </div>
        {/* A hash is looked up in the repository on this computer. */}
        {desktop && (
          <label className="field">
            <span>Commit</span>
            <input
              className="mono"
              placeholder="Hash or prefix"
              value={draft.commitId ?? ""}
              onChange={(event) => change({ commitId: event.target.value || null })}
            />
          </label>
        )}
        <div className="field">
          <span>Due presets</span>
          <div className="preset-row">
            {DUE_PRESETS.map(({ label, days }) => (
              <button key={label} className="button small" onClick={() => change({ dueDate: addDays(today(), days) })}>
                {label}
              </button>
            ))}
            {draft.dueDate && (
              <button className="button small" onClick={() => change({ dueDate: null })}>
                No due date
              </button>
            )}
          </div>
        </div>
      </div>
      {labels.length > 0 && (
        <div className="label-picker" role="group" aria-label="Labels">
          {labels.map((label) => {
            const on = draft.labelIds.includes(label.id);
            return (
              <button
                key={label.id}
                className={`chip label-chip color-${label.color}${on ? " on" : ""}`}
                aria-pressed={on}
                onClick={() => change({ labelIds: on ? draft.labelIds.filter((id) => id !== label.id) : [...draft.labelIds, label.id] })}
              >
                {label.name}
              </button>
            );
          })}
        </div>
      )}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <div className="dialog-buttons">
        {!task && (
          <label className="choice create-more">
            <input type="checkbox" checked={more} onChange={() => setMore(!more)} />
            Create more
          </label>
        )}
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!draft.title.trim() || busy} onClick={create}>
          {task ? "Save" : "Create"}
        </button>
      </div>
    </Modal>
  );
}

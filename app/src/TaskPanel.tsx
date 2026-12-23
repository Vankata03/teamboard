import { useCallback, useEffect, useRef, useState } from "react";
import { Priority, Task, TaskChange, TaskKind } from "./backend/types";
import { today } from "./display";
import { MOD } from "./platform";
import { commandShortcut } from "./commands";
import { Links } from "./components/Links";
import { MarkdownEditor } from "./editor/MarkdownEditor";
import { backend, useModel } from "./model";

const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];

/**
 * The selected work item. Title and notes save after a 2 s pause, on Return in the title, or on
 * leaving the field, as in the Mac app; every other property saves at once.
 */
export function TaskPanel({ task, projectKey }: { task: Task; projectKey: string }) {
  const { lanes, labels, modules, pins, editTask, moveTask, setTaskLabels, select, archiveTask, deleteTask, releaseTask, pinItem, unpinItem, present, version } = useModel();
  const pinned = pins.some((pin) => pin.kind === "task" && pin.item_id === task.id);
  const [copied, setCopied] = useState(false);
  const id = `${projectKey}-${task.number}`;
  const copyId = async () => {
    await navigator.clipboard.writeText(id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const [tab, setTab] = useState<"details" | "history">("details");
  const [title, setTitle] = useState(task.title);
  const [notes, setNotes] = useState(task.notes);
  const timer = useRef<number>(undefined);
  const latest = useRef({ title, notes, task });
  latest.current = { title, notes, task };

  // The text changed elsewhere (another connection, the title field on the card): show the new text,
  // unless this field holds an edit of its own. An unedited field with the caret in it takes the new
  // text too, or leaving it would save the old title back.
  const shownTitle = useRef(task.title);
  useEffect(() => {
    const before = shownTitle.current;
    shownTitle.current = task.title;
    setTitle((current) => (current !== before && document.activeElement?.classList.contains("panel-title") ? current : task.title));
  }, [task.title]);
  useEffect(() => setNotes((current) => (document.activeElement?.closest(".markdown-editor") ? current : task.notes)), [task.notes]);

  const saveText = useCallback(() => {
    window.clearTimeout(timer.current);
    const { title, notes, task } = latest.current;
    const trimmed = title.trim() || task.title;
    if (trimmed === task.title && notes === task.notes) return;
    editTask(task.id, { title: trimmed, notes });
  }, [editTask]);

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
        <button className="card-id copy-id" title="Copy the ID" onClick={copyId}>
          {copied ? "Copied" : id}
        </button>
        <div className="toolbar">
          <button className="button small" title={`Open in the full sheet (${MOD}O)`} onClick={() => present({ kind: "editTask", taskId: task.id })}>
            Expand
          </button>
          <button className="button small" onClick={() => (pinned ? unpinItem("task", task.id) : pinItem("task", task.id))}>
            {pinned ? "Unpin" : "Pin"}
          </button>
          <button className="button small" onClick={() => archiveTask(task.id)} title="Hide it from the board; Archived items brings it back">
            Archive
          </button>
          <button className="button small destructive" onClick={() => deleteTask(task)}>
            Delete
          </button>
          <button className="button small" onClick={() => select(null)}>
            Close
          </button>
        </div>
      </header>
      <input
        className="panel-title"
        aria-label="Title"
        value={title}
        onChange={(event) => (setTitle(event.target.value), later())}
        onBlur={saveText}
        onKeyDown={(event) => event.key === "Enter" && saveText()}
      />
      <div className="tabs panel-tabs" role="tablist">
        {(["details", "history"] as const).map((each) => (
          <button key={each} role="tab" aria-selected={tab === each} className={`tab${tab === each ? " current" : ""}`} onClick={() => setTab(each)}>
            {each === "details" ? "Details" : "History"}
          </button>
        ))}
      </div>
      {tab === "history" && <History task={task} version={version} />}
      <div className="properties" hidden={tab !== "details"}>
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
          <select value={task.priority} onChange={(event) => editTask(task.id, { priority: event.target.value as Priority })}>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {priority === "none" ? "No priority" : priority[0].toUpperCase() + priority.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Type</span>
          <select value={task.kind} onChange={(event) => editTask(task.id, { kind: event.target.value as TaskKind })}>
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind[0].toUpperCase() + kind.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Module</span>
          <select value={task.module_id ?? ""} onChange={(event) => editTask(task.id, { module_id: event.target.value || null })}>
            <option value="">No module</option>
            {modules.map((module) => (
              <option key={module.id} value={module.id}>
                {module.name}
              </option>
            ))}
          </select>
        </label>
        <div className="property">
          <span>Due</span>
          <div className="due-editor">
            <input type="date" aria-label="Due date" value={task.due_date ?? ""} onChange={(event) => editTask(task.id, { due_date: event.target.value || null })} />
            <button className="button small" onClick={() => editTask(task.id, { due_date: today() })}>
              Today
            </button>
            {task.due_date && (
              <button className="button small" onClick={() => editTask(task.id, { due_date: null })}>
                No due date
              </button>
            )}
          </div>
        </div>
        {task.agent && task.agent_session !== "" && (
          <div className="property">
            <span>Agent</span>
            <div className="agent-row">
              <span className={`chip agent-chip agent-${task.agent_session}`}>
                {task.agent} · {task.agent_session === "idle" ? "released" : task.agent_session}
              </span>
              {(task.agent_session === "working" || task.agent_session === "blocked") && (
                <button className="button small" onClick={() => releaseTask(task)} title={`Take it back from ${task.agent}, for another agent`}>
                  Release
                </button>
              )}
            </div>
          </div>
        )}
        <CommitRow task={task} onChange={(commit) => editTask(task.id, { commit_id: commit, commit_date: null })} />
        <div className="property dates">
          <span>Created</span>
          <time>{new Date(task.created_at).toLocaleString()}</time>
        </div>
        {task.completed_at && (
          <div className="property dates">
            <span>Completed</span>
            <time>{new Date(task.completed_at).toLocaleString()}</time>
          </div>
        )}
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
      <div hidden={tab !== "details"}>
        <Links task={task} />
      </div>
      <div hidden={tab !== "details"}>
        <MarkdownEditor value={notes} placeholder="Notes" onChange={(text) => (setNotes(text), later())} onBlur={saveText} />
      </div>
    </aside>
  );
}

/** The item's History, newest first. Each entry can set its value back, as a new edit. */
/** Refetched when another connection writes (`version`) or this item changes (a new `task`). */
function History({ task, version }: { task: Task; version: number | null }) {
  const taskId = task.id;
  const [changes, setChanges] = useState<TaskChange[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);

  useEffect(() => {
    let current = true;
    backend.taskHistory(taskId).then(
      (list) => current && setChanges([...list].sort((a, b) => b.at - a.at)),
      (failure) => current && setError(String(failure.message ?? failure)),
    );
    return () => {
      current = false;
    };
  }, [task, version]);

  const restore = async (seq: number) => {
    setRestoring(seq);
    try {
      await backend.restoreChange(seq);
      await useModel.getState().reload();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
    setRestoring(null);
  };

  if (error) return <div className="error">{error}</div>;
  if (!changes) return null;
  return (
    <ol className="history">
      {changes.map((change, index) => (
        <li key={`${change.seq ?? 0}-${index}`} className="history-entry">
          <div className="history-line">
            <span className="history-field">{change.field}</span>
            {change.outcome && <span className="chip">{change.outcome}</span>}
            <time className="history-time" dateTime={new Date(change.at).toISOString()}>
              {new Date(change.at).toLocaleString()}
            </time>
          </div>
          {change.field !== "created" && (
            <div className="history-values">
              <span className="history-old">{short(change.old_value) || "—"}</span> → <span>{short(change.new_value) || "—"}</span>
            </div>
          )}
          <div className="history-line">
            {change.actor && <span className="history-actor">by {change.actor}</span>}
            {change.seq ? (
              <button className="button small" disabled={restoring !== null} onClick={() => restore(change.seq!)}>
                Restore this
              </button>
            ) : null}
          </div>
        </li>
      ))}
      {changes.length === 0 && <li className="empty">No changes yet.</li>}
    </ol>
  );
}

const short = (text: string) => (text.length > 120 ? `${text.slice(0, 117)}…` : text);

/**
 * The item's commit: seven characters (a click copies the full hash), Git's commit time (a
 * click opens the commit; Hide Commit Date leaves only the words), and ✕ to unlink it. Without one, a field takes a hash or prefix, resolved in the project's repository.
 */
function CommitRow({ task, onChange }: { task: Task; onChange(commit: string | null): void }) {
  const showDate = useModel((state) => state.settings.showCommitDate);
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  if (task.commit_id) {
    const commit = task.commit_id;
    return (
      <div className="property">
        <span>Commit</span>
        <div className="agent-row">
          <button
            className="chip commit-chip"
            title={`Copy ${commit}`}
            onClick={async () => {
              await navigator.clipboard.writeText(commit);
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? "Copied" : commit.slice(0, 7)}
          </button>
          <button className="commit-date" title={`Open commit (${commandShortcut("open-commit")})`} aria-label="Open commit" onClick={() => useModel.getState().openCommit(task)}>
            {showDate && task.commit_date ? <time dateTime={task.commit_date}>{new Date(task.commit_date).toLocaleString()}</time> : "Open commit"}
          </button>
          <button className="link-remove" aria-label="Unlink the commit" onClick={() => onChange(null)}>
            ✕
          </button>
        </div>
      </div>
    );
  }
  return (
    <label className="property">
      <span>Commit</span>
      <input
        className="commit-input mono"
        placeholder="Hash or prefix"
        value={typed}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && typed.trim()) {
            onChange(typed.trim());
            setTyped("");
          }
        }}
      />
    </label>
  );
}

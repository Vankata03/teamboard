import { useEffect, useState } from "react";
import { copyText } from "./clipboard";
import { Priority, Task, TaskChange, TaskKind } from "./backend/types";
import { withShortcut } from "./commands";
import { DueDatePicker } from "./components/DueDatePicker";
import { LabelEditor } from "./components/LabelEditor";
import { shortDate } from "./display";
import { ADD_LINK, Links } from "./components/Links";
import { MarkdownEditor } from "./editor/MarkdownEditor";
import { backend, desktop, useModel } from "./model";
import { keepText, saveText, useUnsavedText } from "./unsaved";

const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];

/**
 * The selected work item. Title and notes save after a 2 s pause, on Return in the title, or on
 * leaving the field, or with the ✓ that shows until the store has them, as in the Mac app; every other
 * property saves at once.
 * `gone`: the item left the page while something was being typed here.
 */
export function TaskPanel({ task, projectKey, gone }: { task: Task; projectKey: string; gone?: boolean }) {
  const { lanes, modules, pins, editTask, moveTask, select, archiveTask, deleteTask, releaseTask, pinItem, unpinItem, present, version } = useModel();
  const mayType = useModel((state) => state.may("edit", task.project_id));
  /** An item that's gone takes no more changes; its text can still be typed in and copied. */
  const may = mayType && !gone;
  const pinned = pins.some((pin) => pin.kind === "task" && pin.item_id === task.id);
  const [copied, setCopied] = useState(false);
  const id = `${projectKey}-${task.number}`;
  const copyId = async () => {
    await copyText(id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  const [tab, setTab] = useState<"details" | "history">("details");
  const unsavedTitle = useUnsavedText(task.id, "title");
  const unsavedNotes = useUnsavedText(task.id, "notes");
  const notes = unsavedNotes?.value ?? task.notes;
  /**
   * The title as it stands in the field while the user types: with spaces at its ends, or empty,
   * neither of which is saved. Another title, from the card or somebody else, shows instead of it.
   */
  const [typed, setTyped] = useState<string | null>(null);
  const current = unsavedTitle?.value ?? task.title;
  const title = typed !== null && (typed.trim() === current || typed.trim() === "") ? typed : current;
  const save = () => void saveText(task.id);
  // Leaving the item saves what's pending.
  useEffect(() => () => void saveText(task.id), [task.id]);

  // The Add link form is on Details.
  useEffect(() => {
    const show = () => setTab("details");
    window.addEventListener(ADD_LINK, show);
    return () => window.removeEventListener(ADD_LINK, show);
  }, []);

  return (
    <aside className="panel" aria-label="Work item">
      <header className="panel-header">
        <button className="card-id copy-id" title="Copy the ID" onClick={copyId}>
          {copied ? "Copied" : id}
        </button>
        <div className="toolbar">
          {may && (
            <>
              <button className="button small" title={withShortcut("Open in the full sheet", "open-task")} onClick={() => present({ kind: "editTask", taskId: task.id })}>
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
            </>
          )}
          <button className="button small" onClick={() => select(null)}>
            Close
          </button>
        </div>
      </header>
      {gone && (
        <div className="error panel-gone" role="alert">
          This work item was archived or deleted elsewhere. Copy what you typed if you still need it.
        </div>
      )}
      <div className="panel-title-row">
        <input
          className="panel-title"
          aria-label="Title"
          readOnly={!mayType}
          value={title}
          onChange={(event) => (setTyped(event.target.value), keepText(task, "title", event.target.value))}
          onBlur={() => (setTyped(null), save())}
          onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && save()}
        />
        {unsavedTitle && <SaveButton what="title" onSave={save} />}
      </div>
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
          <select disabled={!may} value={task.lane_id} onChange={(event) => moveTask(task.id, event.target.value, 0)}>
            {lanes.map((lane) => (
              <option key={lane.id} value={lane.id}>
                {lane.name}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Priority</span>
          <select disabled={!may} value={task.priority} onChange={(event) => editTask(task.id, { priority: event.target.value as Priority })}>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>
                {priority === "none" ? "No priority" : priority[0].toUpperCase() + priority.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Type</span>
          <select disabled={!may} value={task.kind} onChange={(event) => editTask(task.id, { kind: event.target.value as TaskKind })}>
            {KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind[0].toUpperCase() + kind.slice(1)}
              </option>
            ))}
          </select>
        </label>
        <label className="property">
          <span>Module</span>
          <select disabled={!may} value={task.module_id ?? ""} onChange={(event) => editTask(task.id, { module_id: event.target.value || null })}>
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
          {may ? <DueDatePicker value={task.due_date} onChange={(due_date) => editTask(task.id, { due_date })} /> : <div>{task.due_date ? shortDate(task.due_date) : "None"}</div>}
        </div>
        <div className="property">
          <span>Labels</span>
          <LabelEditor task={task} />
        </div>
        {task.agent && task.agent_session !== "" && (
          <div className="property">
            <span>Agent</span>
            <div className="agent-row">
              <span className={`chip agent-chip agent-${task.agent_session}`}>
                {task.agent} · {task.agent_session === "idle" ? "released" : task.agent_session}
              </span>
              {may && (task.agent_session === "working" || task.agent_session === "blocked") && (
                <button className="button small" onClick={() => releaseTask(task)} title={`Take it back from ${task.agent}, for another agent`}>
                  Release
                </button>
              )}
            </div>
          </div>
        )}
        <CommitRow task={task} may={may} onChange={(commit) => editTask(task.id, { commit_id: commit, commit_date: null })} />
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
      </div>
      <div hidden={tab !== "details"}>
        <Links task={task} />
      </div>
      <div hidden={tab !== "details"}>
        <div className="notes-header">
          <span>Notes</span>
          {unsavedNotes && <SaveButton what="notes" onSave={save} />}
        </div>
        <MarkdownEditor value={notes} placeholder={may ? "Add notes…" : "No notes."} onChange={(text) => keepText(task, "notes", text)} onBlur={save} readOnly={!mayType} />
      </div>
    </aside>
  );
}

/** ✓ beside a title or notes with unsaved typing: saves it now. */
function SaveButton({ what, onSave }: { what: string; onSave(): void }) {
  return (
    // The press leaves the caret in the field.
    <button className="button small prominent save-text" aria-label={`Save the ${what}`} title="Not saved yet. Save now" onMouseDown={(event) => event.preventDefault()} onClick={onSave}>
      ✓
    </button>
  );
}

/**
 * The item's History, newest first. Each entry can set its value back, as a new edit, except the one
 * that made the item. Refetched when another connection writes (`version`) or this item changes (a new `task`).
 */
function History({ task, version }: { task: Task; version: number | null }) {
  const taskId = task.id;
  const may = useModel((state) => state.may("edit", task.project_id));
  const members = useModel((state) => state.members);
  /** A member by name, with the agent that worked for them (`sam/claude`); anybody else by what History kept. */
  const nameOf = (actor: string) => {
    const [handle, agent] = actor.split("/");
    const name = members.find((member) => member.handle === handle)?.name;
    return name ? (agent ? `${name} (${agent})` : name) : actor;
  };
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
      useModel.getState().noteRefusal(failure);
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
            {change.actor && <span className="history-actor" title={change.actor}>by {nameOf(change.actor)}</span>}
            {may && change.seq && change.field !== "created" ? (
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
 * The item's commit: seven characters (a click copies the full hash) and ✕ to unlink it, then when
 * Git made it (a click opens the commit; Hide Commit Date leaves the words "Open commit" beside the
 * hash). Without a commit, a field takes a hash or prefix, resolved in the project's repository. Only
 * the desktop app has repositories: a browser shows the hash and the time.
 */
function CommitRow({ task, may, onChange }: { task: Task; may: boolean; onChange(commit: string | null): void }) {
  const showDate = useModel((state) => state.settings.showCommitDate);
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  if (task.commit_id) {
    const commit = task.commit_id;
    const open = (text: React.ReactNode) =>
      desktop ? (
        <button className="commit-date" title={withShortcut("Open commit", "open-commit")} aria-label="Open commit" onClick={() => useModel.getState().openCommit(task)}>
          {text}
        </button>
      ) : (
        text
      );
    const date = showDate && task.commit_date;
    return (
      <>
        <div className="property">
          <span>Commit</span>
          <div className="agent-row">
            <button
              className="chip commit-chip"
              title={`Copy ${commit}`}
              onClick={async () => {
                await copyText(commit);
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1200);
              }}
            >
              {copied ? "Copied" : commit.slice(0, 7)}
            </button>
            {!date && desktop && open("Open commit")}
            {may && (
              <button className="link-remove" aria-label="Unlink the commit" onClick={() => onChange(null)}>
                ✕
              </button>
            )}
          </div>
        </div>
        {date && (
          <div className="property dates">
            <span>Committed</span>
            {open(<time dateTime={date}>{new Date(date).toLocaleString()}</time>)}
          </div>
        )}
      </>
    );
  }
  if (!desktop || !may) return null;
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

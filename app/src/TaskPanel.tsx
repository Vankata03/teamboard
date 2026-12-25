import { useCallback, useEffect, useRef, useState } from "react";
import { copyText } from "./clipboard";
import { Priority, Task, TaskChange, TaskKind } from "./backend/types";
import { withShortcut } from "./commands";
import { DueDatePicker } from "./components/DueDatePicker";
import { LabelEditor } from "./components/LabelEditor";
import { shortDate } from "./display";
import { ADD_LINK, Links } from "./components/Links";
import { MarkdownEditor } from "./editor/MarkdownEditor";
import { backend, desktop, server, useModel } from "./model";

const PRIORITIES: Priority[] = ["none", "low", "medium", "high", "urgent"];
const KINDS: TaskKind[] = ["task", "bug", "feature", "improvement"];

/** Title and notes the store didn't take before the panel closed, by work item, to go on with. */
const unsaved = new Map<string, { title: string; notes: string }>();
/** The item whose title or notes hold typing that isn't saved yet. */
let typingIn: string | null = null;
export const hasUnsavedText = (id: string) => typingIn === id;

/**
 * The selected work item. Title and notes save after a 2 s pause, on Return in the title, or on
 * leaving the field, or with the ✓ that shows while they're unsaved, as in the Mac app; every other property saves at once.
 * `gone`: the item left the page while something was being typed here.
 */
export function TaskPanel({ task, projectKey, gone }: { task: Task; projectKey: string; gone?: boolean }) {
  const { lanes, modules, pins, editTask, moveTask, select, archiveTask, deleteTask, releaseTask, pinItem, unpinItem, present, version, offline, gate } = useModel();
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
  const kept = unsaved.get(task.id);
  const [title, setTitle] = useState(kept?.title ?? task.title);
  const [notes, setNotes] = useState(kept?.notes ?? task.notes);
  /** Which of the two the user has typed in since it was last saved. */
  const typed = useRef({ title: kept !== undefined && kept.title !== task.title, notes: kept !== undefined && kept.notes !== task.notes });
  const timer = useRef<number>(undefined);
  const latest = useRef({ title, notes, task });
  latest.current = { title, notes, task };

  // The text changed elsewhere (another connection, the title field on the card): show the new text,
  // unless this field holds an edit of its own. An unedited field with the caret in it takes the new
  // text too, or leaving it would save the old text back.
  useEffect(() => {
    if (!typed.current.title) setTitle(task.title);
  }, [task.title]);
  useEffect(() => {
    if (!typed.current.notes) setNotes(task.notes);
  }, [task.notes]);

  const settle = useCallback((id: string) => {
    if (!typed.current.title && !typed.current.notes && typingIn === id) typingIn = null;
  }, []);
  const saveText = useCallback(async () => {
    window.clearTimeout(timer.current);
    const { title, notes, task } = latest.current;
    const trimmed = title.trim() || task.title;
    const patch = { ...(trimmed !== task.title ? { title: trimmed } : {}), ...(notes !== task.notes ? { notes } : {}) };
    // What isn't saved stays typed: here, or in `unsaved` once the panel has closed.
    const saved = Object.keys(patch).length === 0 || (await editTask(task.id, patch, task));
    if (saved) {
      unsaved.delete(task.id);
      if (latest.current.title === title) typed.current.title = false;
      if (latest.current.notes === notes) typed.current.notes = false;
    } else unsaved.set(task.id, { title: latest.current.title, notes: latest.current.notes });
    settle(task.id);
  }, [editTask, settle]);

  const later = (field: "title" | "notes") => {
    typed.current[field] = true;
    typingIn = task.id;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(saveText, 2000);
  };
  // Leaving the item saves what's pending.
  useEffect(() => () => void saveText(), [saveText]);
  // Back on the server: what it didn't take is sent again.
  useEffect(() => {
    if (!offline && !gate && unsaved.has(task.id)) void saveText();
  }, [offline, gate, saveText, task.id]);
  // A browser tab can go at any moment; the desktop app's window closes through the app.
  useEffect(() => {
    if (!server) return;
    const hide = () => document.visibilityState === "hidden" && hasUnsavedText(task.id) && void saveText();
    const leave = (event: BeforeUnloadEvent) => {
      if (!hasUnsavedText(task.id)) return;
      void saveText();
      event.preventDefault();
    };
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("beforeunload", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("beforeunload", leave);
    };
  }, [saveText, task.id]);

  // The Add link form is on Details.
  useEffect(() => {
    const show = () => setTab("details");
    window.addEventListener(ADD_LINK, show);
    return () => window.removeEventListener(ADD_LINK, show);
  }, []);

  // An empty title is never saved, and the store trims the ends.
  const titleUnsaved = title.trim() !== "" && title.trim() !== task.title;
  const leaveTitle = () => {
    if (!title.trim()) {
      setTitle(task.title);
      latest.current = { ...latest.current, title: task.title };
    }
    void saveText();
  };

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
          onChange={(event) => (setTitle(event.target.value), later("title"))}
          onBlur={leaveTitle}
          onKeyDown={(event) => event.key === "Enter" && !event.nativeEvent.isComposing && saveText()}
        />
        {titleUnsaved && <SaveButton what="title" onSave={saveText} />}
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
          {notes !== task.notes && <SaveButton what="notes" onSave={saveText} />}
        </div>
        <MarkdownEditor value={notes} placeholder={may ? "Add notes…" : "No notes."} onChange={(text) => (setNotes(text), later("notes"))} onBlur={saveText} readOnly={!mayType} />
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
  /** A member by name; an agent, a program or somebody who left by what History kept. */
  const nameOf = (actor: string) => members.find((member) => member.handle === actor)?.name ?? actor;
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
      useModel.getState().noteRefusal(failure, task.project_id);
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
  if (!desktop) return null;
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

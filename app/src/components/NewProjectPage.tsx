import { useEffect, useRef, useState } from "react";
import { Project } from "../backend/types";
import { commandShortcut } from "../commands";
import { backend, DRAFT_ID, useModel } from "../model";
import { ProjectIcon } from "./IconPicker";

/**
 * The New Project form: a sidebar page after the last project, as in the Mac app. The icon, theme and
 * key follow every change; nothing is saved until Create. The store suggests a free key while the name
 * is typed; typing one's own stops that, and clearing it brings the suggestion back.
 */
export function NewProjectPage({ draft, leaving }: { draft: Project; leaving: boolean }) {
  const { editProjectDraft, cancelNewProject, createProject, present, error } = useModel();
  const [suggested, setSuggested] = useState("");
  const [busy, setBusy] = useState(false);
  const name = useRef<HTMLInputElement>(null);

  // Without scrolling: the page is still outside the sidebar when it starts to slide in.
  useEffect(() => name.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    let current = true;
    if (!draft.name.trim()) {
      setSuggested("");
      return;
    }
    backend.suggestProjectKey(draft.name).then(
      (found) => current && setSuggested(found),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [draft.name]);

  const create = async () => {
    if (!draft.name.trim() || busy) return;
    setBusy(true);
    await createProject();
    setBusy(false);
  };
  const enter = (event: React.KeyboardEvent) => event.key === "Enter" && !event.nativeEvent.isComposing && create();

  return (
    <section
      className="new-project"
      role="form"
      aria-label="New project"
      inert={leaving}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        cancelNewProject();
      }}
    >
      <span className={`new-project-mark project-mark color-${draft.color}`} aria-hidden="true">
        <ProjectIcon icon={draft.icon} />
      </span>
      <h2>New project</h2>
      <p>Each project gets its own page, colors, and work item ids.</p>
      <label className="field">
        <span>Name</span>
        <input ref={name} value={draft.name} placeholder="Project name" onChange={(event) => editProjectDraft({ name: event.target.value })} onKeyDown={enter} />
      </label>
      <label className="field">
        <span>Key</span>
        <input value={draft.key} maxLength={5} spellCheck={false} placeholder={suggested || "KEY"} onChange={(event) => editProjectDraft({ key: event.target.value.toUpperCase() })} onKeyDown={enter} />
        <small className="key-hint">Work items show as {draft.key || suggested || "KEY"}-1.</small>
      </label>
      <button className="button" onClick={() => present({ kind: "projectIcon", projectId: DRAFT_ID })}>
        Choose an icon…
      </button>
      <button className="button" onClick={() => present({ kind: "themeEditor", draft: true })}>
        Choose a theme…
      </button>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      <button className="button prominent" disabled={!draft.name.trim() || busy} onClick={create}>
        Create project
      </button>
      <button className="button" title="Cancel (Esc)" onClick={cancelNewProject}>
        Cancel
      </button>
    </section>
  );
}

/** What a swipe past the last project pulls in; letting go there opens the form. */
export function PlusPage() {
  return (
    <div className="plus-page" aria-hidden="true">
      <span className="plus-page-mark">+</span>
      <span>New project</span>
      <small>{commandShortcut("new-project")}</small>
    </div>
  );
}

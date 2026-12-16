import { useEffect, useState } from "react";
import { backend, useModel } from "../model";
import { Modal } from "./Dialogs";

/**
 * The New Project form: a name, and a key the store suggests while the name is typed (a free one,
 * from `suggest_project_key`). Typing a key of one's own stops the suggestion; clearing it brings
 * the suggestion back.
 */
export function NewProjectDialog() {
  const { createProject, present, error } = useModel();
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [suggested, setSuggested] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    if (!name.trim()) {
      setSuggested("");
      return;
    }
    backend.suggestProjectKey(name).then(
      (found) => current && setSuggested(found),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [name]);

  const shown = key || suggested;
  const create = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const created = await createProject(name.trim(), key.trim());
    setBusy(false);
    if (created) present(null);
  };
  const enter = (event: React.KeyboardEvent) => event.key === "Enter" && create();

  return (
    <Modal title="New project">
      <label className="field">
        <span>Name</span>
        <input value={name} autoFocus placeholder="Project name" onChange={(event) => setName(event.target.value)} onKeyDown={enter} />
      </label>
      <label className="field">
        <span>Key</span>
        <input value={key} maxLength={5} placeholder={suggested || "KEY"} onChange={(event) => setKey(event.target.value.toUpperCase())} onKeyDown={enter} />
        <small className="key-hint">Work items show as {shown || "KEY"}-1.</small>
      </label>
      {error && <div className="error">{error}</div>}
      <div className="dialog-buttons">
        <button className="button" onClick={() => present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!name.trim() || busy} onClick={create}>
          Create project
        </button>
      </div>
    </Modal>
  );
}

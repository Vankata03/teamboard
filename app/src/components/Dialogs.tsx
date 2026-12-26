import { useState } from "react";
import { Confirm, Prompt, useModel } from "../model";
import { has } from "../permissions";
import { useKeptFocus } from "./focus";

/** A modal over the window: Escape or a click outside closes it, or runs `onClose` (a step going back). */
export function Modal({ title, wide, className, onClose, children }: { title: string; wide?: boolean; className?: string; onClose?(): void; children: React.ReactNode }) {
  const close = onClose ?? (() => useModel.getState().present(null));
  const dialog = useKeptFocus<HTMLDivElement>(true);
  return (
    <div className="backdrop" onMouseDown={(event) => event.target === event.currentTarget && close()} onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Kept from the window's own Esc, which would close the whole dialog under a step.
        event.stopPropagation();
        close();
      }}>
      <div ref={dialog} tabIndex={-1} className={`dialog${wide ? " wide" : ""}${className ? ` ${className}` : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function PromptDialog({ prompt }: { prompt: Prompt }) {
  const [value, setValue] = useState(prompt.initial);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!value.trim() || busy) return;
    setBusy(true);
    await prompt.submit(value.trim());
    useModel.getState().present(null);
  };
  return (
    <Modal title={prompt.title}>
      <label className="field">
        <span>{prompt.label}</span>
        <input value={value} autoFocus onFocus={(event) => event.target.select()} onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => event.key === "Enter" && submit()} />
      </label>
      <div className="dialog-buttons">
        <button className="button" onClick={() => useModel.getState().present(null)}>
          Cancel
        </button>
        <button className="button prominent" disabled={!value.trim() || busy} onClick={submit}>
          {prompt.action}
        </button>
      </div>
    </Modal>
  );
}

export function ConfirmDialog({ confirm }: { confirm: Confirm }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    await confirm.confirm();
    useModel.getState().present(null);
  };
  return (
    <Modal title={confirm.title}>
      <p className="dialog-message">{confirm.message}</p>
      <div className="dialog-buttons">
        <button className="button" autoFocus onClick={() => useModel.getState().present(null)}>
          Cancel
        </button>
        <button className="button destructive" disabled={busy} onClick={run}>
          {confirm.action}
        </button>
      </div>
    </Modal>
  );
}

/** Merge the export file into this workspace, or replace everything with it. */
export function ImportChoiceDialog({ path }: { path: string }) {
  const [busy, setBusy] = useState(false);
  // What is here belongs to the team: a file can add to it, and never stands in for it.
  const replica = useModel((state) => has(state, "replica"));
  const finish = async (mode: "merge" | "replace") => {
    setBusy(true);
    await useModel.getState().finishImport(path, mode);
    setBusy(false);
  };
  return (
    <Modal title="Import">
      <p className="dialog-message">
        <code>{path}</code>
      </p>
      <p className="dialog-message">
        Merge adds the file's projects and work items and overwrites items with the same ID.{" "}
        {replica ? "The team gets them too." : "Replace All deletes everything here first; the data it deletes is saved to a backup file."}
      </p>
      <div className="dialog-buttons">
        <button className="button" onClick={() => useModel.getState().present(null)}>
          Cancel
        </button>
        {!replica && (
          <button className="button destructive" disabled={busy} onClick={() => finish("replace")}>
            Replace All
          </button>
        )}
        <button className="button prominent" autoFocus disabled={busy} onClick={() => finish("merge")}>
          Merge
        </button>
      </div>
    </Modal>
  );
}

export function MessageDialog({ title, message }: { title: string; message: string }) {
  return (
    <Modal title={title}>
      <p className="dialog-message">{message}</p>
      <div className="dialog-buttons">
        <button className="button prominent" autoFocus onClick={() => useModel.getState().present(null)}>
          OK
        </button>
      </div>
    </Modal>
  );
}

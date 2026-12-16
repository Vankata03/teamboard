import { useState } from "react";
import { Confirm, Prompt, useModel } from "../model";

/** A modal over the window: Escape or a click outside closes it. */
export function Modal({ title, children }: { title: string; children: React.ReactNode }) {
  const close = () => useModel.getState().present(null);
  return (
    <div className="backdrop" onMouseDown={(event) => event.target === event.currentTarget && close()} onKeyDown={(event) => event.key === "Escape" && close()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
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

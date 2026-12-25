import { useState } from "react";
import { copyText } from "../clipboard";
import { CommitDetails } from "../backend/types";
import { useModel } from "../model";
import { Modal } from "./Dialogs";

/** A commit from the project's linked repository, as Git prints it: author, dates, message, files. */
export function CommitDialog({ commit }: { commit: CommitDetails }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await copyText(commit.id);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };
  return (
    <Modal title={`Commit ${commit.id.slice(0, 7)}`} wide>
      <pre className="commit-text" tabIndex={0} aria-label="Commit details">
        {commit.text}
      </pre>
      <div className="dialog-buttons">
        <button className="button" title={commit.id} onClick={copy}>
          {copied ? "Copied" : "Copy full commit ID"}
        </button>
        <button className="button prominent" autoFocus onClick={() => useModel.getState().present(null)}>
          Done
        </button>
      </div>
    </Modal>
  );
}

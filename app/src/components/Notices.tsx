import { useState } from "react";
import { copyText } from "../clipboard";
import { useModel } from "../model";
import { openWorkspace as openedWorkspace } from "../permissions";
import { retryNow } from "../session";
import { discardText, saveText, Unsaved, user, useUnsaved } from "../unsaved";
import { isStuck } from "./SyncStatus";

/**
 * What the page has to say at the bottom of the window: the server can't be reached, sync needs the
 * user, and which work items have typing that didn't save, wherever the user is now.
 */
export function Notices() {
  const { offline, team, workspaces, selectedId, openTask, openWorkspace, present } = useModel();
  const texts = useUnsaved((state) => state.texts);
  const stuck = Object.values(texts).filter((text) => text.trouble && text.user === user());

  const open = async (text: Unsaved) => {
    present(null);
    if (workspaces?.current !== text.workspace) await openWorkspace(text.workspace);
    if (useModel.getState().workspaces?.current === text.workspace) await openTask(text.task);
  };
  const discard = (text: Unsaved) =>
    present({
      kind: "confirm",
      title: `Discard the unsaved ${text.field}?`,
      message: `${text.name} keeps the ${text.field} it has. What you typed is gone.`,
      action: "Discard",
      confirm: async () => discardText(text),
    });

  return (
    <div className="notices" role="status">
      {/* The line in the sidebar shows it; here it is read out. */}
      {team?.phase === "offline" && <span className="visually-hidden">Offline. Your edits are sent when the server is back.</span>}
      {team && <TeamNotice key={team.workspace} />}
      {offline && (
        <div className="notice">
          Not connected to the server. Trying again…
          <button className="button small" onClick={retryNow}>
            Try now
          </button>
        </div>
      )}
      {stuck.map((text) => {
        const what = `the ${text.field} of ${text.name}`;
        return (
          <div className="notice" key={`${text.workspace} ${text.task.id} ${text.field}`}>
            {text.trouble === "waiting" && `Your change to ${what} isn't saved yet. Trying again…`}
            {text.trouble === "refused" && `Your change to ${what} couldn't be saved.`}
            {text.trouble === "changed" && `You changed ${what} before OpenBoard ended, and it has been changed again since.`}
            {text.trouble === "changed" && workspaces?.current === text.workspace && (
              <button className="button small" aria-label={`Save ${what} as typed`} onClick={() => void saveText(text.task.id)}>
                Save mine
              </button>
            )}
            {(selectedId !== text.task.id || workspaces?.current !== text.workspace) && (
              <button className="button small" aria-label={`Open ${text.name}`} onClick={() => open(text)}>
                Open
              </button>
            )}
            <button className="button small" aria-label={`Copy ${what} as typed`} onClick={() => copyText(text.value)}>
              Copy
            </button>
            <button className="button small" aria-label={`Discard ${what} as typed`} onClick={() => discard(text)}>
              Discard…
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** Sync that waits for the user, and edits the server didn't take, until they are looked at or put off. */
function TeamNotice() {
  const { team, present, workspaces, presentation } = useModel();
  const [putOff, setPutOff] = useState({ phase: "", refused: 0 });
  if (!team) return null;
  const name = openedWorkspace({ workspaces })?.name ?? "this workspace";
  const later = (what: string, off: Partial<typeof putOff>) => (
    <button className="button small" aria-label={`Not now: ${what}`} onClick={() => setPutOff({ ...putOff, ...off })}>
      Not now
    </button>
  );
  const asked = presentation?.kind === "sync" || presentation?.kind === "refused" || presentation?.kind === "leaveServer";
  if (asked) return null;
  const stuck = {
    signed_out: [`Sign in again to sync ${name}.`, "Sign in…"],
    removed: [`You're no longer a member of ${name}.`, "Keep or remove…"],
    untrusted: [`The server of ${name} can't be trusted. Nothing is sent to it.`, "Details…"],
    incompatible: [`${name} needs an update to sync.`, "Details…"],
    failed: [`${name} stopped syncing.`, "Details…"],
  }[team.phase as string];
  return (
    <>
      {isStuck(team) && stuck && putOff.phase !== team.phase && (
        <div className={`notice${team.phase === "untrusted" ? " warning" : ""}`}>
          {stuck[0]}
          <button className="button small" onClick={() => present({ kind: team.phase === "removed" ? "leaveServer" : "sync" })}>
            {stuck[1]}
          </button>
          {later(stuck[0], { phase: team.phase })}
        </div>
      )}
      {team.refused > putOff.refused && (
        <div className="notice">
          The server didn't take {team.refused} of your changes.
          <button className="button small" onClick={() => present({ kind: "refused" })}>
            Show…
          </button>
          {later("refused changes", { refused: team.refused })}
        </div>
      )}
    </>
  );
}
